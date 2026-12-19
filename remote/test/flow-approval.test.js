'use strict';
const { gitRepo } = require('./helpers/git-fixture.js');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { waitFor } = require('./helpers/wait-for.js');
const flow = require('../flow');
const { testWindow } = require('./fixtures/window.js');

test('合入闸门按改名两端和真实 mode 检查，正常源文件和补丁正文里的示例不受影响', async t => {
  const { mergeBlock, mergeFileRisks } = require('../flow-allow.js');
  for (const name of ['.claude/settings.json', '子目录/.claude-team/settings.local.json',
    'sub\\.CLAUDE2\\SeTTings.extra.JsOn', '.claude_dev/settings-test.json', '.mcp.json', 'sub\\.MCP.JSON']) {
    for (const files of [[{ path: name }], [{ from: name, path: 'new.txt' }]]) {
      assert.match(mergeBlock(files), /Claude|MCP/, name);
      assert.match(mergeFileRisks(files).join(''), /Claude|MCP/, name);
    }
  }
  const ok = [{ path: 'src/settings.json' }, { path: '.claude/README.md' }, { path: 'x.mcp.json' }];
  assert.deepEqual(mergeFileRisks(ok), []);
  assert.equal(mergeBlock(ok, '+new file mode 120000\n+diff --git a/.mcp.json b/.mcp.json\n'), '');
  for (const line of ['new file mode 120000', 'new mode 120000', 'index 0000001..a123456 120000'])
    assert.match(mergeBlock(ok, 'diff --git a/link b/link\n' + line + '\r\n'), /符号链接/);
  // 直接构造索引，Windows 不需开启文件链接权限。
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'merge-link-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  gitRepo(cwd, { target: 'text' });
  const git = args => require('node:child_process').execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  const hash = git(['hash-object', '-w', 'target']).toString().trim();
  const link = name => git(['update-index', '--add', '--cacheinfo', '120000,' + hash + ',' + name]);
  link('old');
  const before = git(['write-tree']).toString().trim();
  git(['update-index', '--force-remove', 'old']);
  link('new');
  const after = git(['write-tree']).toString().trim();
  const snapshot = await require('../flow-view.js').treePatch(git, before, after, () => false);
  assert.doesNotMatch(snapshot.bytes.toString(), /120000/);
  assert.deepEqual(snapshot.files, [{ st: 'R', from: 'old', path: 'new', add: 0, del: 0, bin: false, mode: '120000' }]);
  assert.match(mergeBlock(snapshot.files), /符号链接/);
});

test('执行机回执里的配置与软链不自动合并，MCP 和手机按实际字节拦下，签名窗口核对后仍能批准', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'merge-gates-'));
  const f = flow({ HOME: home, CONF_DIR: home }, { offlineExecutors: true, noTimers: true });
  t.after(() => { f._t.saveNow(); fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 }); });
  const sign = testWindow(home);
  const node = 'worker', project = 'demo';
  const call = (route, data) => f.nodes.handle(node, '/node/' + route, { v: 1, ...data });
  await f.nodes.register({ action: 'add', name: node });
  await call('hello', { node, version: '1', platform: 'linux', sandboxed: 'bwrap', requiresApproval: false, concurrency: 1,
    executors: [{ id: 'codex' }], projects: [{ id: project, label: project, path: '/project' }] });
  f.cfg().verify['node:worker/demo'] = 'npm test';
  const submit = async (name, mode) => {
    const j = await f._t.create({ node, project, executor: 'codex', mode: 'write', prompt: '改一行', batch: false, pre_review: false });
    const [spec] = (await call('poll', { running: [] })).jobs;
    assert.equal(spec.id, j.id);
    const bytes = Buffer.from('diff --git a/' + name + ' b/' + name + '\nnew file mode ' + mode + '\n--- /dev/null\n+++ b/' + name + '\n@@ -0,0 +1 @@\n+target\n');
    await call('result', { id: j.id, attempt: spec.attempt, status: 'ok', rounds: 1, answer: '完成',
      files: [{ path: name, st: 'A', add: 1, del: 0, bin: false }], verifies: [{ code: 0, at: Date.now(), out: 'ok' }],
      patch: bytes.toString('base64'), sha256: crypto.createHash('sha256').update(bytes).digest('hex') });
    return j;
  };
  for (const [name, mode, why] of [['link', '120000', /符号链接/], ['nested/.Claude-v2/settings.local.json', '100644', /Claude/],
    ['.MCP.JSON', '100644', /MCP/]]) {
    const j = await submit(name, mode);
    assert.equal(j.status, 'awaiting', j.log);
    assert.match(j.risk.join(''), why);
    const body = { action: 'approve', id: j.id, sha256: j.sha256 };
    // 模拟升级前的老单：没有风险记录，清单也没报 mode，只能靠合入前核对实际字节。
    delete j.patchBlock;
    j.risk = [];
    for (const source of ['mcp', 'feishu']) {
      const [code, r] = await f.handle('/flow/action', 'POST', new URLSearchParams(), () => body, source);
      assert.equal(code, 403, source);
      assert.match(r.error, /控制台|电脑/, source);
      assert.equal(j.status, 'awaiting');
    }
    const [, detail] = await f.handle('/flow/job', 'GET', new URLSearchParams({ id: j.id }), null, 'console');
    assert.equal(detail.hardBlock, undefined);
    assert.equal(detail.windowCanApprove, true);
    assert.match(detail.risk.join(''), why);
    // 风险表项不是红线硬挡：用户在签名窗口核对后照常批准。
    const [code, r] = await f.handle('/flow/action', 'POST', new URLSearchParams(), () => sign(body), 'console');
    assert.equal(code, 200, r.error);
    assert.equal(j.status, 'applying');
    const [applySpec] = (await call('poll', { running: [] })).apply;
    assert.equal(applySpec.id, j.id);
    await call('applied', { id: j.id, attempt: applySpec.attempt, ok: true, commit: 'a'.repeat(40) });
    assert.equal(j.status, 'applied');
  }
  const normal = await submit('src/settings.json', '100644');
  assert.equal(normal.status, 'applying', normal.log);
  assert.deepEqual((await call('poll', { running: [] })).apply.map(s => s.id), [normal.id]);
});

test('VPS 切换旧检查点按当轮补丁重算风险，MCP 批不了软链轮次，切回普通版本能签名合入', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'merge-round-'));
  const store = path.join(dir, 'flow'), cwd = path.join(dir, 'repo');
  fs.mkdirSync(store);
  fs.mkdirSync(cwd);
  const good = gitRepo(cwd, { text: 'before\n' }, { autocrlf: false, patch: { text: 'after\n' } });
  const bad = 'diff --git a/link b/link\nnew file mode 120000\n--- /dev/null\n+++ b/link\n@@ -0,0 +1 @@\n+target\n';
  const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
  const rounds = [{ n: 1, files: [{ path: 'link' }], sha256: hash(bad) },
    { n: 2, files: [{ path: 'text' }], final: true, sha256: hash(good) }];
  fs.writeFileSync(path.join(store, 'job.r1.patch'), bad);
  fs.writeFileSync(path.join(store, 'job.patch'), good);
  fs.writeFileSync(path.join(store, 'jobs.json'), JSON.stringify([{ id: 'job', sha256: hash(good), status: 'awaiting',
    root: cwd, cwd, executor: 'codex', mode: 'write', files: rounds[1].files, round: 2, rounds, log: '' }]));
  const f = flow({ HOME: dir, CONF_DIR: dir }, { noTimers: true }), sign = testWindow(dir);
  t.after(() => { f._t.saveNow(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); });
  const action = data => f.handle('/flow/action', 'POST', new URLSearchParams(), () => data, 'console');
  const select = n => action({ id: 'job', action: 'use-round', n });
  const approve = bytes => action(sign({ id: 'job', action: 'approve', sha256: hash(bytes) }));
  const r1 = (await select(1))[1];
  assert.match(r1.risk.join(''), /符号链接/);
  assert.equal(r1.hardBlock, undefined, '风险表项不是红线硬挡，窗口核对后可批');
  const viaMcp = await f.handle('/flow/action', 'POST', new URLSearchParams(), () => ({ id: 'job', action: 'approve', sha256: hash(bad) }), 'mcp');
  assert.equal(viaMcp[0], 403);
  assert.equal(fs.lstatSync(path.join(cwd, 'link'), { throwIfNoEntry: false }), undefined);
  const r2 = (await select(2))[1];
  assert.doesNotMatch(r2.risk.join(''), /符号链接/);
  assert.equal(r2.windowCanApprove, true);
  assert.equal((await approve(good))[1].status, 'applied');
  assert.equal(fs.readFileSync(path.join(cwd, 'text'), 'utf8'), 'after\n');
});

test('派单身份不能改目录验收和批准开关；低风险单可经 MCP 批准，开关关掉后只认窗口', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-roles-'));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  const cwd = fs.realpathSync(dir), store = path.join(dir, 'flow');
  fs.mkdirSync(store);
  const base = { status: 'awaiting', cwd, files: [], sha256: 'a'.repeat(64), verify: 'npm test', verifyResult: { code: 0 } };
  const low = { ...base, id: 'j1', verifySource: 'saved' };
  const temp = { ...base, id: 'j2', verifySource: 'dispatch' };
  const low2 = { ...base, id: 'j3', verifySource: 'saved' };
  const run = (id, wait) => ({ id, status: 'waiting', steps: [{ type: 'confirm' }], i: 1, wait });
  fs.writeFileSync(path.join(store, 'jobs.json'), JSON.stringify([low, temp, low2]));
  fs.writeFileSync(path.join(store, 'runs.json'), JSON.stringify([run('r1', { kind: 'confirm' }), run('r2', { kind: 'confirm', manual: true }), run('r3', { kind: 'confirm' })]));
  const api = flow({ HOME: cwd, CONF_DIR: dir }, { noTimers: true });
  const post = (p, fields, source) => api.handle('/flow/' + p, 'POST', new URLSearchParams(), () => ({
    actor: 'you', by: 'you', via: '控制台', from: 'page', ...fields,
  }), source);
  const cfgFile = () => JSON.parse(fs.readFileSync(path.join(store, 'config.json')));
  assert.equal((await post('config', { dir: cwd, verify: base.verify }, 'console'))[0], 200);
  assert.deepEqual(api._t.assess(low), []);
  for (const source of ['mcp', 'client']) {
    assert.equal((await post('config', { dir: cwd, verify: 'true' }, source))[0], 403);
    assert.equal((await post('config', { mcp_approve: true }, source))[0], 403);
    assert.equal((await post('jobs', { cwd, verify: 'true', save_verify: true }, source))[0], 403);
    const [rc, data] = await post('action', { action: 'approve', id: temp.id, sha256: temp.sha256 }, source);
    assert.equal(rc, 403);
    assert.match(data.error, source === 'mcp' ? /临时给的/ : /请更新本机控制台/);
    assert.equal((await post('runs', { action: 'continue', id: 'r2' }, source))[0], 403, '要人工确认的那步仍只认窗口');
  }
  assert.deepEqual(api._t.jobs()[1], temp, '拒绝请求不能把任务标为用户已处理');
  assert.deepEqual(cfgFile().verify, { [cwd]: base.verify });
  // 开关默认开（用户临时授权）：低风险单过得了权限这一关（这里没有真补丁，后面读补丁失败，但不是 403）
  assert.notEqual((await post('action', { action: 'approve', id: low.id, sha256: low.sha256 }, 'mcp'))[0], 403);
  assert.equal((await post('runs', { action: 'continue', id: 'r1' }, 'mcp'))[0], 200);
  // 收回：控制台一处关掉，之后 MCP 批准和流程继续都 403
  const [oc, od] = await post('config', { mcp_approve: false }, 'console');
  assert.equal(oc, 200);
  assert.equal(od.mcpApprove, false);
  assert.equal(cfgFile().mcpApprove, false);
  const [ac, ad] = await post('action', { action: 'approve', id: low2.id, sha256: low2.sha256 }, 'mcp');
  assert.equal(ac, 403);
  assert.match(ad.error, /关闭/);
  assert.deepEqual(api._t.jobs()[2], low2);
  assert.equal((await post('runs', { action: 'continue', id: 'r3' }, 'mcp'))[0], 403);
  const sign = testWindow(dir), resume = { action: 'continue', id: 'r3' };
  for (const [route, b] of [['runs', resume], ['action', { action: 'approve', id: low2.id, sha256: low2.sha256 }]]) {
    const [code, data] = await post(route, b, 'console'); // agent 将 x-vpsc-window: 1 映射成 console
    assert.equal(code, 403);
    assert.match(data.error, /请更新本机控制台/);
  }
  const signed = sign(resume);
  assert.equal((await post('window-action', signed, 'mcp'))[0], 403);
  assert.equal((await post('window-action', { ...signed, action: 'stop' }, 'client'))[0], 403);
  assert.equal((await post('window-action', signed, 'client'))[0], 200);
  assert.match((await post('window-action', signed, 'console'))[1].error, /已使用/);
  assert.equal((await post('window-action', sign({ ...resume, id: 'r2' }), 'client'))[0], 200);
});
test('用例数下降进合并风险表：单子等批准、MCP 批不了，用例数不降的同款单不受影响', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-drop-'));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  const cwd = fs.realpathSync(dir), store = path.join(dir, 'flow');
  fs.mkdirSync(store);
  const files = [{ st: 'M', path: 'src/app.js', add: 2, del: 1 }, { st: 'D', path: 'test/old.test.js', add: 0, del: 20 }];
  const base = { status: 'awaiting', cwd, files, sha256: 'a'.repeat(64), verify: 'npm test', verifySource: 'saved' };
  const dropped = { ...base, id: 'j-drop', verifyResult: { code: 0, testsDrop: { base: 5, current: 3 } } };
  const kept = { ...base, id: 'j-kept', verifyResult: { code: 0 } };
  fs.writeFileSync(path.join(store, 'jobs.json'), JSON.stringify([dropped, kept]));
  const api = flow({ HOME: cwd, CONF_DIR: dir }, { noTimers: true });
  const post = (p, fields, source) => api.handle('/flow/' + p, 'POST', new URLSearchParams(), () => ({
    actor: 'you', by: 'you', via: '控制台', from: 'page', ...fields,
  }), source);
  assert.equal((await post('config', { dir: cwd, verify: base.verify }, 'console'))[0], 200);
  const why = api._t.assess(api._t.jobs()[0]);
  assert.ok(why.includes('用例数下降 2 条（起点 5 条，本次 3 条；删了测试文件：test/old.test.js）'), why.join('\n'));
  assert.ok(!why.includes('验收没通过'), '用例数下降不算验收失败');
  const [rc, data] = await post('action', { action: 'approve', id: dropped.id, sha256: dropped.sha256 }, 'mcp');
  assert.equal(rc, 403);
  assert.match(data.error, /用例数下降 2 条/);
  // 反例：同样的改动、用例数没降，风险表里没有这条
  assert.ok(!api._t.assess(api._t.jobs()[1]).some(r => r.startsWith('用例数下降')));
});

test('签过的窗口请求可批准人工流程中核对过的实际补丁', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-signed-merge-'));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  const cwd = path.join(dir, 'repo'), store = path.join(dir, 'flow');
  fs.mkdirSync(cwd);
  fs.mkdirSync(store);
  const file = path.join(cwd, 'text');
  const patch = gitRepo(cwd, { text: 'before\n' }, { autocrlf: false, emailUser: 't', patch: { text: 'after\n' } });
  const sha256 = crypto.createHash('sha256').update(patch).digest('hex');
  const b = { id: 'j1', action: 'approve', sha256 };
  fs.writeFileSync(path.join(store, 'j1.patch'), patch);
  fs.writeFileSync(path.join(store, 'jobs.json'), JSON.stringify([{ id: b.id, sha256, status: 'awaiting',
    root: cwd, cwd, mode: 'write', files: [{ path: 'text' }], log: '', needsApproval: true, pipe: 'r1' }]));
  fs.writeFileSync(path.join(store, 'runs.json'), JSON.stringify([{ id: 'r1', status: 'waiting', wait: { kind: 'approve', job: b.id, manual: true } }]));
  const api = flow({ HOME: dir, CONF_DIR: dir }, { noTimers: true }), sign = testWindow(dir);
  const post = (p, data, source) => api.handle('/flow/' + p, 'POST', new URLSearchParams(), () => data, source);
  const get = (source, seen = '1') => api.handle('/flow/job', 'GET', new URLSearchParams({ id: b.id, seen }), () => ({}), source);
  // 「你花的时间」：只有控制台窗口在前台点开详情才算看到，Claude / 脚本读详情、窗口后台刷新不算
  for (const source of ['mcp', 'client']) { assert.equal((await get(source))[0], 200); assert.equal(api._t.jobs()[0].seenAt, undefined); }
  await get('console', '');
  assert.equal(api._t.jobs()[0].seenAt, undefined);
  assert.equal((await get('console'))[0], 200);
  const seenAt = api._t.jobs()[0].seenAt;
  assert.ok(seenAt > 0);
  await get('console');
  assert.equal(api._t.jobs()[0].seenAt, seenAt, '第二次点开不改');
  assert.equal((await post('action', b, 'mcp'))[0], 403);
  assert.equal((await post('action', b, 'console'))[0], 403);
  const signed = sign(b);
  const [rc, error] = await post('window-action', { ...signed, sha256: '0'.repeat(64) }, 'client');
  assert.equal(rc, 403);
  assert.match(error.error, /校验失败/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'before\n');
  const [ok, job] = await post('window-action', signed, 'client');
  assert.equal(ok, 200, job.error);
  assert.equal(job.status, 'applied', job.error);
  const accepted = JSON.parse(fs.readFileSync(path.join(store, 'ledger.jsonl'), 'utf8'));
  assert.equal(accepted.result, 'accepted');
  assert.equal(accepted.accepted.root, b.id);
  assert.equal(fs.readFileSync(file, 'utf8'), 'after\n');
  assert.equal((await post('window-action', signed, 'client'))[0], 403);
  const rec = await waitFor(() => {
    try { return fs.readFileSync(path.join(store, 'usage.jsonl'), 'utf8').split('\n').filter(Boolean).map(JSON.parse).find(r => r.kind === 'decide'); }
    catch { return null; }
  }, { timeout: 5000, step: 10, message: '批准后记一条「你花的时间」' });
  assert.ok(rec, '批准后记一条「你花的时间」');
  assert.deepEqual([rec.id, rec.act, rec.by, rec.team], [b.id, 'approve', 'you', '流程']);
  assert.ok(rec.wait >= 0 && rec.look >= 0 && rec.total >= rec.look);
  assert.ok(api._t.jobs()[0].decidedAt > 0);
});
test('目录配置没写进去时，派单不能把这条验收当成已保存', async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-verify-save-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'flow/config.json'), { recursive: true });
  const api = flow({ HOME: dir, CONF_DIR: dir }, { noTimers: true });
  const [rc, data] = await api.handle('/flow/config', 'POST', new URLSearchParams(), () => ({ dir, verify: 'true' }), 'console');
  assert.equal(rc, 400);
  assert.match(data.error, /没写进去/);
  assert.match(api._t.assess({ cwd: dir, files: [], sha256: 'hash', verify: 'true', verifyResult: { code: 0 } }).join('；'), /临时给的/);
});

test('MCP 工具：保存验收只在控制台；批准 / 流程继续保留（用户临时授权，服务端开关可收回）', async () => {
  const { TOOLS } = require('../flow-mcp.js');
  const schema = (name) => TOOLS.find((v) => v.name === name).inputSchema.properties;
  assert.ok(schema('dispatch').verify);
  assert.equal(schema('dispatch').save_verify, undefined);
  assert.ok(schema('control').action.enum.includes('approve'));
  assert.ok(schema('control').sha256);
  assert.ok(schema('pipes').action.enum.includes('continue'));
});

test('流程合并待处理补丁时保留模板和临时验收的风险项', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-pipe-approval-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = path.join(dir, 'flow'), saved = 'npm test';
  fs.mkdirSync(store);
  fs.writeFileSync(path.join(store, 'config.json'), JSON.stringify({ verify: { [dir]: saved } }));
  const { assess } = flow({ HOME: dir, CONF_DIR: dir }, { noTimers: true })._t;
  const jobs = new Map(), merged = [];
  const templates = [
    { id: 'manual', job: { verify: saved, needs_approval: true } },
    { id: 'temporary', job: { verify: 'true' } },
    { id: 'saved', job: { verify: saved } },
  ];
  const pipe = require('../flow-pipe.js')({
    DIR: dir, EXEC: {}, TERMINAL: new Set(['awaiting']), risks: assess, event() {},
    findTpl: (id) => templates.find((tpl) => tpl.id === id), find: (id) => jobs.get(id),
    create: async (b) => {
      const j = { ...b, id: b.pipe, mode: 'write', status: 'awaiting', sha256: 'hash', needsApproval: b.needs_approval,
        files: [{ path: 'text' }], verifyResult: { code: 0 } };
      jobs.set(j.id, j);
      return j;
    },
    approve: async (j) => { merged.push(j.id); return true; },
  });
  for (const tpl of templates) {
    const run = await pipe.start('', { def: { name: tpl.id, steps: [{ type: 'job', tpl: tpl.id }] }, cwd: dir });
    for (let n = 0; n < 150 && run.status === 'running'; n++) await delay(20);
    if (tpl.id === 'saved') {
      assert.equal(run.status, 'done', run.log);
      assert.deepEqual(merged, [run.id]);
    } else {
      assert.equal(run.status, 'waiting', run.log);
      assert.equal(run.wait.kind, 'approve');
      assert.match(run.wait.why, tpl.id === 'manual' ? /派单时要求先给你看/ : /验收命令是派单时临时给的/);
      assert.deepEqual(merged, []);
    }
  }
});

// 要真的 bwrap 沙箱和 /usr/bin/git：只在 Linux 上跑（VPS / CI），本机 Windows 跳过
const { noSandbox } = require('./fixtures/sandbox.js');
test('完整补丁、批准来源和审查流程', { skip: noSandbox() }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-approval-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const conf = path.join(dir, 'conf'), store = path.join(conf, 'flow');
  fs.mkdirSync(store, { recursive: true });
  fs.writeFileSync(path.join(store, 'config.json'), JSON.stringify({ protectedPaths: ['custom/'] }));
  const bin = path.join(dir, '.local/bin');
  fs.mkdirSync(bin, { recursive: true });
  // 审批测试只做本地编辑。在写单和只读审查中都核对断网执行者的边界。
  const parentNet = fs.readlinkSync('/proc/self/ns/net');
  fs.writeFileSync(path.join(bin, 'cursor-agent'), `#!/bin/sh
set -eu
test "$(readlink /proc/self/ns/net)" != '${parentNet}'
test ! -e /run/vpsc-egress.sock
test -z "\${HTTPS_PROXY:-}\${ALL_PROXY:-}"
[ "$1" = "-p" ] || exit 0
for arg do [ "$arg" != ask ] || exec sh review; done
exec sh edit
`, { mode: 0o700 });
  async function repo(edit = 'echo changed > text', review = 'echo 结论：通过') {
    const cwd = fs.mkdtempSync(path.join(dir, 'repo-'));
    gitRepo(cwd, { text: 'original\n', 'local/caller-auth.js': 'auth\n', edit: edit + '\n', review: review + '\n' },
      { env: { HOME: dir, PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1' } });
    await success('config', { dir: cwd, verify: defaults.verify });
    return cwd;
  }
  const api = flow({ HOME: dir, CONF_DIR: conf }, { offlineExecutors: true });
  const sign = testWindow(conf);
  const call = (p, body, id, source = 'console') => api.handle('/flow/' + p, body ? 'POST' : 'GET', new URLSearchParams({ id }), () => source === 'console' && body?.action === 'approve' ? sign(body) : body, source);
  const success = async (...args) => {
    const [code, data] = await call(...args);
    assert.equal(code, 200, data.error);
    return data;
  };
  async function until(read, done) {
    const limit = Date.now() + 45000;
    let last;
    do { last = await read(); if (done(last)) return last; await delay(60); } while (Date.now() < limit);
    assert.fail('等待超时：' + (last.log || last.status));
  }
  const defaults = { executor: 'cursor', mode: 'write', model: 'test', verify: 'test -s edit', retries: 0 };
  const dispatch = async (cwd, fields, source = 'console') => {
    const j = await success('jobs', { ...defaults, ...fields, cwd, prompt: '测试改动' }, null, source);
    return until(() => success('job', null, j.id), (v) => Boolean(v.endedAt));
  };
  // 故意让自报身份与调用来源相反，检查权限和审计都只认路由提供的身份。
  const approve = (j, source, hash) => call('action', { id: j.id, action: 'approve', sha256: hash, by: source === 'mcp' ? 'you' : 'claude' }, null, source);
  await t.test('普通单自动合并，验收缺失或命中保护路径时等窗口批准', async () => {
    assert.equal((await dispatch(await repo())).status, 'applied');
    assert.equal((await dispatch(await repo(), { verify: undefined })).status, 'applied');
    const remembered = await repo();
    assert.equal((await dispatch(remembered, { verify: 'test -f text', save_verify: true })).status, 'applied');
    assert.equal((await dispatch(remembered, { verify: undefined })).verify, 'test -f text');
    for (const command of ['echo reference-result', 'echo reference-result; exit 127']) {
      const cwd = await repo(), j = await dispatch(cwd, {
        verify: command, verifySource: 'saved', via: '控制台', batch: false, pre_review: false,
      }, 'mcp');
      assert.equal(j.status, 'awaiting', j.log);
      assert.ok(j.risk.includes('验收命令是派单时临时给的，不是这个目录保存过的'));
      assert.match(j.log, /验收.*临时命令：结果只当参考/);
      assert.match(j.verifyResult.out, /reference-result/);
      assert.equal(j.verifyResult.code, command.includes('127') ? 127 : 0);
      assert.equal(fs.readFileSync(path.join(cwd, 'text'), 'utf8'), 'original\n');
    }
    for (const [edit, fields, reason] of [
      ['echo changed > text', { verify: '' }, /未自动检查/],
      ['echo changed > text', { verify: 'false' }, /验收没通过/],
      ['git mv local/caller-auth.js moved', {}, /受保护.*local\/caller-auth\.js/],
      ['mkdir custom && git mv text custom/new', {}, /受保护.*custom\/new/],
    ]) {
      const j = await dispatch(await repo(edit), fields);
      assert.equal(j.status, 'awaiting', j.log);
      assert.match(j.risk.join('；'), reason);
      assert.equal((await approve(j, 'mcp', j.sha256))[0], 403);
      if (edit.startsWith('git mv')) assert.equal(j.fileList[0].from, 'local/caller-auth.js');
    }
  });
  await t.test('缺指纹、错指纹、补丁换版都拒绝，窗口可合并核对过的原版', async () => {
    const cwd = await repo(), j = await dispatch(cwd, { needs_approval: true });
    const file = path.join(store, j.id + '.patch'), bytes = fs.readFileSync(file);
    assert.equal(j.sha256, crypto.createHash('sha256').update(bytes).digest('hex'));
    assert.equal((await approve(j, 'console', undefined))[0], 403);
    assert.equal((await approve(j, 'console', '0'.repeat(64)))[0], 400);
    for (const source of ['client', 'mcp']) {
      const [rc, result] = await approve(j, source, j.sha256);
      assert.equal(rc, 403); assert.match(result.error, source === 'mcp' ? /控制台.*派单时要求先给你看/ : /请更新本机控制台/);
    }
    assert.equal((await call('jobs', { ...defaults, cwd, prompt: '返工', carry: j.id }, null, 'mcp'))[0], 400);
    fs.appendFileSync(file, 'changed');
    assert.equal((await approve(j, 'console', j.sha256))[0], 400);
    assert.equal((await success('job', null, j.id)).sha256, '');
    assert.equal(fs.readFileSync(path.join(cwd, 'text'), 'utf8'), 'original\n');
    fs.writeFileSync(file, bytes);
    assert.equal((await approve(j, 'console', j.sha256))[1].status, 'applied');
    assert.equal(fs.readFileSync(path.join(cwd, 'text'), 'utf8'), 'changed\n');
    const audit = await until(() => success('audit'), (r) => r.list.some((a) => a.id === j.id && a.act === '批准并合并'));
    assert.equal(audit.list.find((a) => a.id === j.id && a.act === '批准并合并').who, 'you');
  });
  await t.test('流程保留确认要求，超长不派审查，不能判定时转人工', async () => {
    const cases = [
      { pass: true }, { pass: true, verify: undefined },
      { verify: 'true', reason: /验收命令是派单时临时给的/ }, { template: true, reason: /派单时要求先给你看/ },
      { legacy: true, remove: true, reason: /派单时要求先给你看/ },
      { edit: "head -c 41000 /dev/zero | tr '\\0' x > text", reason: /太长/, noReview: true },
      { review: 'echo 没写结论', reason: /唯一明确/, retry: true },
      { review: 'echo 结论：不通过; seq 45; echo 结论：通过', reason: /唯一明确/ },
      { review: 'echo 结论：通过; exit 1', reason: /没能给出结论/ },
      { review: 'echo 结论：不通过', fail: true },
    ];
    for (const c of cases) {
      c.cwd = await repo(c.edit, c.review);
      let first = { type: 'job', job: { ...defaults, ...('verify' in c ? { verify: c.verify } : {}), ...(c.legacy ? {} : { needs_approval: false }) } };
      if (c.template) {
        const tpl = await success('templates', { ...defaults, action: 'save', name: '先给我看', needs_approval: true, prompt: '检查模板', cwd: c.cwd });
        first = { type: 'job', tpl: tpl.id };
      }
      const steps = [first, { type: 'review', executor: 'cursor' }];
      const run = await success('runs', { action: 'start', prompt: '检查流程', cwd: c.cwd, maxLoops: 0, steps });
      c.id = run.id;
    }
    for (const c of cases) {
      const r = await until(() => success('runs', null, c.id), (v) => v.status !== 'running');
      assert.equal(r.status, c.pass ? 'done' : c.fail ? 'failed' : 'waiting', r.log);
      assert.equal(r.jobs.filter((x) => x.kind === 'review').length, c.noReview ? 0 : 1);
      const j = await success('job', null, r.jobs[0].id);
      assert.equal(j.status, c.pass ? 'applied' : 'awaiting', j.log);
      if (!c.pass) assert.equal(fs.readFileSync(path.join(c.cwd, 'text'), 'utf8'), 'original\n');
      if (!c.reason) continue;
      assert.equal(r.wait.kind, 'approve');
      assert.match(j.risk.join('；'), c.reason);
      assert.equal((await approve(j, 'mcp', j.sha256))[0], 403);
      assert.equal((await call('runs', { action: 'continue', id: c.id, by: 'you' }, null, 'mcp'))[0], 400);
      if (c.remove) {
        await success('action', { action: 'delete', id: j.id });
        const stopped = await until(() => success('runs', null, c.id), (v) => v.status !== 'waiting');
        assert.equal(stopped.status, 'failed'); assert.match(stopped.why, /找不到/);
        continue;
      }
      if (c.retry) {
        const n = await success('action', { id: j.id, action: 'retry' }, null, 'mcp');
        const retried = await until(() => success('job', null, n.id), (v) => Boolean(v.endedAt));
        assert.equal(retried.status, 'awaiting', retried.log);
        assert.equal(retried.needs_approval, true);
      }
      assert.equal((await approve(j, 'console', j.sha256))[1].status, 'applied');
    }
  });
});

test('L1-03 pipes 委托携带 via 且 agy 流程 continue 拦截对 pipes / 缺 via 生效，非 agy 与 stop 不受影响', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-l103-'));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  const cwd = path.join(dir, 'repo'), store = path.join(dir, 'flow');
  fs.mkdirSync(cwd); fs.mkdirSync(store);
  const runs = [
    { id: 'r-agy-1', status: 'waiting', via: '反重力', steps: [{ type: 'job', job: { executor: 'agy' } }, { type: 'confirm' }], i: 2, wait: { kind: 'confirm' } },
    { id: 'r-agy-2', status: 'waiting', via: '反重力', steps: [{ type: 'job', job: { executor: 'agy' } }, { type: 'confirm' }], i: 2, wait: { kind: 'confirm' } },
    { id: 'r-agy-stop', status: 'waiting', via: '反重力', steps: [{ type: 'job', job: { executor: 'agy' } }, { type: 'confirm' }], i: 2, wait: { kind: 'confirm' } },
    { id: 'r-ok-mcp', status: 'waiting', via: 'Claude 终端 / 工作台', steps: [{ type: 'job', job: { executor: 'codex' } }, { type: 'confirm' }], i: 2, wait: { kind: 'confirm' } },
    { id: 'r-ok-page', status: 'waiting', via: '控制台', steps: [{ type: 'job', job: { executor: 'codex' } }, { type: 'confirm' }], i: 2, wait: { kind: 'confirm' } },
    { id: 'r-agy-page', status: 'waiting', via: '反重力', steps: [{ type: 'job', job: { executor: 'agy' } }, { type: 'confirm' }], i: 2, wait: { kind: 'confirm' } },
  ];
  fs.writeFileSync(path.join(store, 'runs.json'), JSON.stringify(runs));
  const api = flow({ HOME: cwd, CONF_DIR: dir }, { noTimers: true });
  const sign = testWindow(dir);
  const { createRegistry } = require('../actions.js');
  const seenBodies = [];
  const actions = createRegistry({
    callFlow: async (route, method, q, body, source) => {
      seenBodies.push({ route, method, body, source });
      return api.handle(route, method, q, () => body, source);
    },
  });

  // 正例 1：pipes 委托对 agy 单 continue 被拒并给可读原因，且委托载荷明确带 via='pipes'
  await assert.rejects(
    () => actions.act('pipes', { source: 'mcp' }, { action: 'continue', id: 'r-agy-1' }),
    (e) => e.status === 403 && /反重力|控制台/.test(e.message)
  );
  assert.equal(seenBodies.at(-1).body.via, 'pipes');

  // 正例 2：缺 via 直接调用对 agy 单 continue 同样被拒
  const [noViaCode, noViaData] = await api.handle('/flow/runs', 'POST', new URLSearchParams(), () => ({ action: 'continue', id: 'r-agy-2' }), 'mcp');
  assert.equal(noViaCode, 403);
  assert.match(noViaData.error, /反重力|控制台/);

  // 反例 1：主控 / 页面正常 continue 非 agy 单照常成功
  const [mcpOk] = await api.handle('/flow/runs', 'POST', new URLSearchParams(), () => ({ action: 'continue', id: 'r-ok-mcp', via: 'Claude 终端 / 工作台' }), 'mcp');
  assert.equal(mcpOk, 200);
  const [pageOk] = await api.handle('/flow/window-action', 'POST', new URLSearchParams(), () => sign({ action: 'continue', id: 'r-ok-page' }), 'console');
  assert.equal(pageOk, 200);
  // 反例 1b：用户在控制台窗口（签名）继续反重力流程照常成功
  const [agyPageOk] = await api.handle('/flow/runs', 'POST', new URLSearchParams(), () => sign({ action: 'continue', id: 'r-agy-page' }), 'console');
  assert.equal(agyPageOk, 200);

  // 反例 2：pipes 委托对 agy 单 stop 照常成功
  const stopped = await actions.act('pipes', { source: 'mcp' }, { action: 'stop', id: 'r-agy-stop' });
  assert.equal(stopped.status, 'stopped');
  assert.equal(seenBodies.at(-1).body.via, 'pipes');
});
