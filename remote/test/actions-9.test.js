'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter, once } = require('node:events');
const { execFileSync } = require('node:child_process');

const actionsMod = require('../actions.js');
const flowFactory = require('../flow.js');
const featuresMod = require('../features.js');
const nodeProto = require('../node-proto.js');
const nodeRegistry = require('../flow-nodes.js');
const nodeAgent = require('../../local/node-agent.js');
const nodeConfig = require('../../local/node-config.js');
const vcMod = require('../../bin/vc.js');
const { gitRepo } = require('./helpers/git-fixture.js');

function temp(t) {
  // Windows 的临时目录在 AppData 下，节点会当受保护目录拒绝；同 helpers/home-node.js 放主目录下
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(process.platform === 'win32' ? os.homedir() : os.tmpdir(), 'vpsc-actions9-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function loadMcpHarness(onRequest) {
  const file = require.resolve('../flow-mcp.js');
  const mod = { exports: {} };
  const requireLocal = require('node:module').createRequire(file);
  const requests = [];
  function request(opts, cb) {
    const req = new EventEmitter();
    let body = null;
    req.write = text => { body = JSON.parse(text); };
    req.end = () => {
      requests.push({ method: opts.method, path: opts.path, body });
      const reply = onRequest ? onRequest(opts.method, opts.path, body) : { status: 200, data: {} };
      const response = Object.assign(new EventEmitter(), { statusCode: reply.status ?? 200 });
      cb(response);
      response.emit('data', JSON.stringify(reply.data ?? {}));
      response.emit('end');
    };
    return req;
  }
  const load = name => name === 'http' ? { request } : name === 'fs' ? { ...fs, readFileSync: (f, enc) => String(f).endsWith('flow-mcp.token') ? 'mcp-test-tok' : fs.readFileSync(f, enc) } : requireLocal(name);
  load.main = mod;
  const stdin = new EventEmitter();
  const replies = new EventEmitter();
  const proc = { stdin, stdout: { write: s => replies.emit('reply', JSON.parse(s)) }, argv: [], env: {} };
  vm.compileFunction(fs.readFileSync(file, 'utf8'), ['require', 'module', 'process'])(load, mod, proc);
  let rid = 0;
  async function rpc(method, params = {}) {
    const id = ++rid;
    const waited = once(replies, 'reply');
    stdin.emit('data', JSON.stringify({ id, method, params }) + '\n');
    return (await waited)[0];
  }
  return { mod: mod.exports, requests, rpc };
}

test('§1 一致性守卫：id/slash/aliases 不重复、pinned 1..6、非 ui/nav 有 run、MCP 与 vc help 全对齐', async t => {
  // 控制面在节点共用的基础表尾部登记本机查询；两页工具要和真正用于 /flow/act 的完整表逐项对齐。
  const { items: ACTIONS } = flowFactory.controlActions({}, temp(t));
  assert.deepEqual(ACTIONS.map(a => a.id), [...actionsMod.ACTIONS.map(a => a.id), 'rootcause', 'query-output', 'job-file']);
  assert.deepEqual(ACTIONS.map(a => a.surfaces.mcp), [...actionsMod.ACTIONS.map(a => a.surfaces.mcp), 'rootcause', 'query_output', 'job_file']);
  const rootcause = ACTIONS.find(a => a.id === 'rootcause');
  assert.equal(rootcause.readonly, true);
  assert.equal(rootcause.auth, 'master');
  const ids = new Set();
  const slashes = new Set();
  const pinnedMap = new Map();

  for (const item of ACTIONS) {
    assert.match(item.id, /^[a-z][a-z0-9-]*$/, item.id);
    assert.ok(!ids.has(item.id), '重复 id: ' + item.id);
    ids.add(item.id);
    if (item.slash !== null) {
      assert.ok(!slashes.has(item.slash), '重复 slash: ' + item.slash);
      slashes.add(item.slash);
    }
    for (const al of item.aliases || []) {
      assert.ok(!slashes.has(al), '重复 alias: ' + al);
      slashes.add(al);
    }
    if (item.pinned > 0) {
      assert.ok(item.pinned >= 1 && item.pinned <= 6, 'pinned 超范围: ' + item.id);
      assert.ok(!pinnedMap.has(item.pinned), '重复 pinned: ' + item.pinned);
      pinnedMap.set(item.pinned, item.id);
    }
    if (item.kind !== 'ui' && item.kind !== 'nav') {
      assert.equal(typeof item.run, 'function', item.id + ' 缺少 run');
    }
  }
  assert.deepEqual(
    [1, 2, 3, 4, 5, 6].map(n => pinnedMap.get(n)),
    ['review', 'status', 'cost', 'compact', 'doctor', 'memory']
  );

  // MCP tools/list 两页合并后与注册表 surfaces.mcp 双向对齐（board_* 除外）
  const mcp = loadMcpHarness();
  const page1 = (await mcp.rpc('tools/list')).result;
  const page2 = page1.nextCursor ? (await mcp.rpc('tools/list', { cursor: page1.nextCursor })).result : { tools: [] };
  const mcpToolNames = new Set([...page1.tools, ...page2.tools].map(t => t.name));

  const regMcpNames = new Set();
  for (const item of ACTIONS) {
    if (item.surfaces.mcp) {
      assert.ok(mcpToolNames.has(item.surfaces.mcp), `注册表 ${item.id} 的 surfaces.mcp=${item.surfaces.mcp} 不在 MCP tools/list 中`);
      regMcpNames.add(item.surfaces.mcp);
    }
  }
  for (const toolName of mcpToolNames) {
    if (toolName.startsWith('board_')) continue;
    assert.ok(regMcpNames.has(toolName), `MCP 工具 ${toolName} 未在控制面动作注册表中登记`);
  }

  // 每个 surfaces.vc 非空的项，vc help 输出里都有这条
  const helpOut = [];
  const code = await vcMod.runVc(['help'], {
    consoles: [],
    log: s => helpOut.push(s),
    err: s => helpOut.push(s),
  });
  assert.equal(code, 0);
  const helpText = helpOut.join('\n');
  for (const item of ACTIONS) {
    if (item.surfaces.vc) {
      assert.match(helpText, new RegExp(`\\bvc\\s+${item.surfaces.vc}\\b`), `vc help 缺少 ${item.surfaces.vc}`);
    }
  }

  // 新路由在 features.js routeFeature 与回环开关表登记
  for (const r of ['/flow/actions', '/flow/act', '/flow/project-files', '/api/flow/actions', '/api/vps/flow/project-files']) {
    assert.equal(featuresMod.routeFeature(r), 'actionRegistry', r);
  }
  assert.equal(featuresMod.enabled('loop').actionRegistry, true);
  assert.equal(featuresMod.enabled('personal').actionRegistry, true);
  assert.equal(featuresMod.enabled('product').actionRegistry, true);
});

test('§1 list(ctx) enabled/why、9b 动作启用、CLI approve 403、ui/nav 400 与 9a 五个只读 run', async t => {
  const home = temp(t);
  const conf = path.join(home, '.conf');
  fs.mkdirSync(conf, { recursive: true });
  const repo = path.join(home, 'demo');
  gitRepo(repo, { 'index.js': 'module.exports = 1;\n' });

  const fakeChats = new Map([
    ['c-main', {
      id: 'c-main', title: '主控会话', master: 'claude', slot: 'work',
      model: 'claude-sonnet-4-5', cost: 0.42, ctx: 50000, ctxMax: 200000,
      turns: 6, running: false,
      compactions: [{ at: 1700000000000, beforeCtx: 160000, afterCtx: 22000, turns: 12 }],
    }],
  ]);

  const f = flowFactory({
    HOME: home, CONF_DIR: conf,
    getAi: () => ({ list: async () => ({ accounts: [] }) }),
  }, {
    noTimers: true,
    getChat: id => fakeChats.get(id) || null,
  });
  t.after(() => f._t.saveNow());

  // 造一张在跑单和一张已结束写单（写入 ledger）
  const jobs = f._t.jobs();
  const runningJob = {
    id: 'jrun1', title: '运行中任务', status: 'running', mode: 'read',
    executor: 'codex', model: 'gpt-5', node: 'vps', cwd: repo,
    createdAt: Date.now() - 10000, startedAt: Date.now() - 8000, execMs: 8000,
    round: 2, budget: { mins: 30, tok: 100000, amount: 5 }, tok: { in: 1200, out: 300 },
    log: '', files: [],
  };
  const awaitingJob = {
    id: 'jwait1', title: '待批写单', status: 'awaiting', mode: 'write',
    executor: 'codex', model: 'gpt-5', node: 'vps', cwd: repo,
    createdAt: Date.now() - 20000, startedAt: Date.now() - 19000, endedAt: Date.now() - 5000, execMs: 14000,
    round: 1, tok: { in: 2000, out: 500, cached: 100 }, ledgerCost: 0.05, sha256: 'a'.repeat(64),
    files: [{ st: 'M', path: 'index.js', add: 2, del: 1, bin: false }], log: '',
  };
  jobs.push(runningJob, awaitingJob);
  f.ledger.job(awaitingJob, 'default');

  // 1. 在跑的单 review 灰（这单还在跑，跑完再审），POST /flow/act 回 409 带 why
  const [c1, listRunning] = await f.handle('/flow/actions', 'GET', new URLSearchParams({ job: 'jrun1' }), () => ({}), 'console');
  assert.equal(c1, 200);
  const revRunning = listRunning.actions.find(a => a.id === 'review');
  assert.equal(revRunning.enabled, false);
  assert.match(revRunning.why, /还在跑/);
  const [rcRun, rbRun] = await f.handle('/flow/act', 'POST', new URLSearchParams(), () => ({ action: 'review', job: 'jrun1' }), 'console');
  assert.equal(rcRun, 409);
  assert.match(rbRun.why, /还在跑/);

  // 2. 9b 落地后，§2-§8 在条件满足时均 enabled:true，不再回 501「下一单做」
  const [, listReady] = await f.handle('/flow/actions', 'GET', new URLSearchParams({ job: 'jwait1', chat: 'c-main' }), () => ({}), 'console');
  for (const id9b of ['review', 'commit', 'pr', 'compact', 'btw', 'ci-rework', 'init', 'doctor']) {
    const item = listReady.actions.find(a => a.id === id9b);
    assert.equal(item.enabled, true, id9b);
    assert.equal(item.why, '', id9b);
    const [sc, sb] = await f.handle('/flow/act', 'POST', new URLSearchParams(), () => ({ action: id9b, job: 'jwait1', chat: 'c-main' }), 'console');
    assert.notEqual(sc, 501, id9b);
    assert.notEqual(sb.error, '下一单做', id9b);
  }
  const [docC, docR] = await f.handle('/flow/act', 'POST', new URLSearchParams(), () => ({ action: 'doctor' }), 'console');
  assert.equal(docC, 200);
  assert.ok(Array.isArray(docR.checks) && docR.checks.length > 0);
  const [cmtC, cmtR] = await f.handle('/flow/act', 'POST', new URLSearchParams(), () => ({ action: 'commit', job: 'jwait1' }), 'console');
  assert.equal(cmtC, 200);
  assert.equal(typeof cmtR.draft, 'string');

  // 3. 轻量模型关掉（textModel: 'off'）→ btw / pr / init 灰且带明确原因，POST /flow/act 回 409
  await f.handle('/flow/config', 'POST', new URLSearchParams(), () => ({ textModel: 'off' }), 'console');
  const [, listTextOff] = await f.handle('/flow/actions', 'GET', new URLSearchParams({ job: 'jwait1' }), () => ({}), 'console');
  for (const id of ['btw', 'pr', 'init']) {
    const item = listTextOff.actions.find(a => a.id === id);
    assert.equal(item.enabled, false, id);
    assert.match(item.why, /轻量模型/, id);
    const [sc, sb] = await f.handle('/flow/act', 'POST', new URLSearchParams(), () => ({ action: id, job: 'jwait1' }), 'console');
    assert.equal(sc, 409, id);
    assert.match(sb.why, /轻量模型/, id);
  }
  await f.handle('/flow/config', 'POST', new URLSearchParams(), () => ({ textModel: 'auto' }), 'console');

  // 4. CLI 来源（client）调 approve → list 里 enabled:false，POST /flow/act 回 403 带 why；无窗口签名伪造 console 同样 403
  const [, listCli] = await f.handle('/flow/actions', 'GET', new URLSearchParams({ job: 'jwait1' }), () => ({}), 'client');
  const appCli = listCli.actions.find(a => a.id === 'approve');
  assert.equal(appCli.enabled, false);
  assert.match(appCli.why, /窗口/);
  const [ac1, ab1] = await f.handle('/flow/act', 'POST', new URLSearchParams(), () => ({ action: 'approve', job: 'jwait1', args: { sha256: awaitingJob.sha256 } }), 'client');
  assert.equal(ac1, 403);
  assert.match(ab1.why, /窗口/);
  const [ac2] = await f.handle('/flow/act', 'POST', new URLSearchParams(), () => ({ action: 'approve', job: 'jwait1', args: { sha256: awaitingJob.sha256 } }), 'console');
  assert.equal(ac2, 403);

  // 5. ui / nav 动作调 /flow/act 回 400「这是界面动作」
  for (const uiAct of ['clear', 'model', 'permissions', 'config', 'login']) {
    const [uc, ub] = await f.handle('/flow/act', 'POST', new URLSearchParams(), () => ({ action: uiAct }), 'console');
    assert.equal(uc, 400, uiAct);
    assert.equal(ub.error, '这是界面动作', uiAct);
  }

  // 6. status / cost / context / help / memory 五个 9a run
  const [stJobC, stJob] = await f.handle('/flow/act', 'POST', new URLSearchParams(), () => ({ action: 'status', job: 'jrun1' }), 'mcp');
  assert.equal(stJobC, 200);
  assert.equal(stJob.scope, 'job');
  assert.equal(stJob.status, 'running');
  assert.equal(stJob.node, 'vps');
  assert.equal(stJob.executor, 'codex');
  assert.equal(stJob.round, 2);
  assert.equal(stJob.budget.usedTok, 1500);
  assert.equal(stJob.budget.usedCur, 'USD', '没走网关：按 API 标价估的美元');
  runningJob.gateway = { tokens: 1500, amount: 1.2 }; // D24：网关单金额是人民币
  const [, stGw] = await f.handle('/flow/act', 'POST', new URLSearchParams(), () => ({ action: 'status', job: 'jrun1' }), 'mcp');
  assert.deepEqual([stGw.budget.usedAmount, stGw.budget.usedCur], [1.2, 'CNY']);
  delete runningJob.gateway;

  const [stChatC, stChat] = await f.handle('/flow/act', 'POST', new URLSearchParams(), () => ({ action: 'status', chat: 'c-main' }), 'console');
  assert.equal(stChatC, 200);
  assert.equal(stChat.scope, 'chat');
  assert.equal(stChat.master, 'claude');
  assert.equal(stChat.account, 'work');
  assert.equal(stChat.ctxPct, 25);
  assert.equal(stChat.cost, 0.42);

  const [stGlobC, stGlob] = await f.handle('/flow/act', 'POST', new URLSearchParams(), () => ({ action: 'status' }), 'client');
  assert.equal(stGlobC, 200);
  assert.equal(stGlob.scope, 'global');
  assert.equal(stGlob.running, 1);
  assert.equal(stGlob.awaiting, 1);
  assert.equal(stGlob.nodesOnline, 1);
  assert.equal(typeof stGlob.gatewayToday, 'number');

  const [coJobC, coJob] = await f.handle('/flow/act', 'POST', new URLSearchParams(), () => ({ action: 'cost', job: 'jwait1' }), 'console');
  assert.equal(coJobC, 200);
  assert.equal(coJob.scope, 'job');
  assert.equal(coJob.row.id, 'jwait1');
  assert.equal(coJob.row.tok.in, 2000);
  assert.deepEqual([coJob.cost, coJob.cur], [0.05, 'USD']);
  awaitingJob.gateway = { tokens: 2500, amount: 0.8 }; // 网关单：账本里有美元估算，也要报人民币实付
  const [, coGw] = await f.handle('/flow/act', 'POST', new URLSearchParams(), () => ({ action: 'cost', job: 'jwait1' }), 'console');
  assert.deepEqual([coGw.cost, coGw.cur], [0.8, 'CNY']);
  delete awaitingJob.gateway;

  const [coChatC, coChat] = await f.handle('/flow/act', 'POST', new URLSearchParams(), () => ({ action: 'cost', chat: 'c-main' }), 'console');
  assert.equal(coChatC, 200);
  assert.equal(coChat.cost, 0.42);
  assert.equal(coChat.turns, 6);

  const [coGlobC, coGlob] = await f.handle('/flow/act', 'POST', new URLSearchParams(), () => ({ action: 'cost' }), 'console');
  assert.equal(coGlobC, 200);
  assert.equal(coGlob.scope, 'global');
  assert.equal(coGlob.weeks.length, 2);

  const [ctxNoChat] = await f.handle('/flow/act', 'POST', new URLSearchParams(), () => ({ action: 'context' }), 'console');
  assert.equal(ctxNoChat, 409);
  const [ctxOkC, ctxOk] = await f.handle('/flow/act', 'POST', new URLSearchParams(), () => ({ action: 'context', chat: 'c-main' }), 'console');
  assert.equal(ctxOkC, 200);
  assert.equal(ctxOk.ctx, 50000);
  assert.equal(ctxOk.ctxMax, 200000);
  assert.equal(ctxOk.turns, 6);
  assert.equal(ctxOk.lastCompaction.beforeCtx, 160000);
  assert.equal(ctxOk.lastCompaction.afterCtx, 22000);

  const [hlpC, hlp] = await f.handle('/flow/act', 'POST', new URLSearchParams(), () => ({ action: 'help' }), 'console');
  assert.equal(hlpC, 200);
  assert.ok(Array.isArray(hlp.actions) && hlp.actions.length >= 20);
  assert.ok(Array.isArray(hlp.shortcuts) && hlp.shortcuts.length >= 3);

  const [memC, mem] = await f.handle('/flow/act', 'POST', new URLSearchParams(), () => ({ action: 'memory', cwd: repo }), 'console');
  assert.equal(memC, 200);
  assert.equal(typeof mem.rules, 'number');
  assert.equal(typeof mem.drafts, 'number');
  assert.equal(typeof mem.lessons, 'number');
});

test('§1 /flow/act 转调旧动作（cancel、retry）与原接口行为、状态及错误码完全一致', async t => {
  const home = temp(t);
  const conf = path.join(home, '.conf');
  fs.mkdirSync(conf, { recursive: true });
  const repo = path.join(home, 'proj');
  gitRepo(repo, { 'a.txt': 'hi\n' });

  const f = flowFactory({ HOME: home, CONF_DIR: conf }, { noTimers: true });
  t.after(() => f._t.saveNow());
  await f.nodes.register({ action: 'add', name: 'w1' });
  await f.nodes.handle('w1', '/node/hello', {
    v: 1, node: 'w1', version: '1', platform: 'linux', sandboxed: 'bwrap',
    concurrency: 1, requiresApproval: false,
    projects: [{ id: 'demo', label: '测试', path: '/demo' }],
    executors: [{ id: 'codex', models: ['m1'] }],
  });

  // cancel：分别通过 /flow/action 和 /flow/act 取消两张同构排队单，再对已取消单重复取消对比错误码
  const jA = await f._t.create({ executor: 'codex', node: 'w1', project: 'demo', model: 'm1', prompt: '任务A' });
  const jB = await f._t.create({ executor: 'codex', node: 'w1', project: 'demo', model: 'm1', prompt: '任务B' });

  const [cOrig, rOrig] = await f.handle('/flow/action', 'POST', new URLSearchParams(), () => ({ id: jA.id, action: 'cancel' }), 'client');
  const [cAct, rAct] = await f.handle('/flow/act', 'POST', new URLSearchParams(), () => ({ action: 'cancel', job: jB.id }), 'client');
  assert.equal(cAct, cOrig);
  assert.equal(rAct.status, rOrig.status);
  assert.equal(rAct.status, 'cancelled');

  const [errOrigC, errOrig] = await f.handle('/flow/action', 'POST', new URLSearchParams(), () => ({ id: jA.id, action: 'cancel' }), 'client');
  const [errActC, errAct] = await f.handle('/flow/act', 'POST', new URLSearchParams(), () => ({ action: 'cancel', job: jB.id }), 'client');
  assert.equal(errActC, errOrigC);
  assert.equal(errAct.error, errOrig.error);

  // retry：分别通过 /flow/action 和 /flow/act 重做这两张已结束单，并对比对在跑单重做的错误码
  const [rtOrigC, rtOrig] = await f.handle('/flow/action', 'POST', new URLSearchParams(), () => ({ id: jA.id, action: 'retry', note: '加日志' }), 'client');
  const [rtActC, rtAct] = await f.handle('/flow/act', 'POST', new URLSearchParams(), () => ({ action: 'retry', job: jB.id, args: { note: '加日志' } }), 'client');
  assert.equal(rtActC, rtOrigC);
  assert.equal(rtAct.status, rtOrig.status);
  assert.equal(rtAct.parent, jB.id);
  assert.equal(rtOrig.parent, jA.id);

  // 对还在排队的重做新单再点 retry，两边报错一致
  const [runErrOrigC, runErrOrig] = await f.handle('/flow/action', 'POST', new URLSearchParams(), () => ({ id: rtOrig.id, action: 'retry' }), 'client');
  const [runErrActC, runErrAct] = await f.handle('/flow/act', 'POST', new URLSearchParams(), () => ({ action: 'retry', job: rtAct.id }), 'client');
  assert.equal(runErrActC, runErrOrigC);
  assert.equal(runErrAct.error, runErrOrig.error);
});

test('§9 project-files：排序单测、私密路径过滤、非 git 遍历跳过与上限截断、软链接禁越界、30 秒缓存', async t => {
  const { rankFiles, isPrivatePath, listProjectFiles, createFileCache } = actionsMod;

  // 1. 排序各 rank + 滤 rank 4 + 同 rank 短路径优先 + 大小写不敏感
  const candidates = [
    'packages/core/flow',
    'flow',
    'src/flow-helper.js',
    'docs/flow-spec/readme.md',
    'notes/about-flow.txt',
    'misc/f_l_o_w.js',
  ];
  const res = rankFiles(candidates, 'FlOw');
  assert.deepEqual(res, [
    { path: 'flow', score: 0 },
    { path: 'packages/core/flow', score: 0 },
    { path: 'src/flow-helper.js', score: 1 },
    { path: 'docs/flow-spec/readme.md', score: 2 },
    { path: 'notes/about-flow.txt', score: 3 },
  ]);
  assert.deepEqual(rankFiles(['misc/f_l_o_w.js', 'other.js'], 'FLW'), [{ path: 'misc/f_l_o_w.js', score: 4 }]);
  assert.deepEqual(
    rankFiles(['old.js', 'mid.js', 'new.js'], '', { recent: ['new.js', 'mid.js'] }).map(x => x.path),
    ['new.js', 'mid.js', 'old.js']
  );

  // 2. 私密路径排除
  for (const secretPath of ['.env', '.env.production', 'sub/.env.test', 'k/ca.pem', 'k/server.key', 'id_rsa', 'id_ed25519_work', 'bundle.p12', '.ssh/known_hosts', 'credentials/api.json', 'secrets/key.txt']) {
    assert.equal(isPrivatePath(secretPath), true, secretPath);
  }
  for (const okPath of ['src/index.js', 'local/caller-auth.js', 'docs/key-concepts.md']) {
    assert.equal(isPrivatePath(okPath), false, okPath);
  }

  // 3. 非 git 目录遍历：跳过忽略目录与隐藏目录、排除私密文件、拒绝出界软链接、上限 truncated、30 秒缓存
  const root = temp(t);
  const outside = temp(t);
  fs.writeFileSync(path.join(outside, 'secret-outside.txt'), 'out');

  const proj = path.join(root, 'walk-app');
  for (const d of ['src', 'node_modules/pkg', 'dist', 'build', 'out', '.venv/lib', '__pycache__', '.hidden', 'secrets']) {
    fs.mkdirSync(path.join(proj, d), { recursive: true });
  }
  fs.writeFileSync(path.join(proj, 'src/a.js'), '1');
  fs.writeFileSync(path.join(proj, 'src/b.js'), '2');
  fs.writeFileSync(path.join(proj, 'README.md'), '3');
  fs.writeFileSync(path.join(proj, '.env.local'), 'SECRET=1');
  fs.writeFileSync(path.join(proj, 'cert.pem'), 'PEM');
  fs.writeFileSync(path.join(proj, 'node_modules/pkg/index.js'), 'skip');
  fs.writeFileSync(path.join(proj, 'dist/bundle.js'), 'skip');
  fs.writeFileSync(path.join(proj, 'build/out.js'), 'skip');
  fs.writeFileSync(path.join(proj, 'out/gen.js'), 'skip');
  fs.writeFileSync(path.join(proj, '.venv/lib/site.py'), 'skip');
  fs.writeFileSync(path.join(proj, '__pycache__/x.pyc'), 'skip');
  fs.writeFileSync(path.join(proj, '.hidden/hide.js'), 'skip');
  fs.writeFileSync(path.join(proj, 'secrets/db.json'), 'skip');
  // Windows 普通用户建文件软链接会 EPERM：建不了就跳过这一步（目录用 junction 不需要管理员）
  try { fs.symlinkSync(path.join(outside, 'secret-outside.txt'), path.join(proj, 'src/escape.txt')); } catch (e) { if (e.code !== 'EPERM') throw e; }
  fs.symlinkSync(outside, path.join(proj, 'escape-dir'), process.platform === 'win32' ? 'junction' : 'dir');

  let clock = 1000;
  const cache = createFileCache({ ttlMs: 30000, now: () => clock });
  const walked = await listProjectFiles(proj, { cache });
  assert.equal(walked.source, 'walk');
  assert.equal(walked.truncated, false);
  assert.deepEqual(walked.files.map(f => f.path).sort(), ['README.md', 'src/a.js', 'src/b.js']);

  // 30 秒内新增文件命中缓存，满 30 秒后刷新
  fs.writeFileSync(path.join(proj, 'src/c.js'), '4');
  clock += 10000;
  const cachedRes = await listProjectFiles(proj, { cache });
  assert.equal(cachedRes.total, 3);
  clock += 25000;
  const refreshed = await listProjectFiles(proj, { cache });
  assert.equal(refreshed.total, 4);
  assert.ok(refreshed.files.some(f => f.path === 'src/c.js'));

  // 总数上限截断
  const capped = await listProjectFiles(proj, { cache: false, maxFiles: 2 });
  assert.equal(capped.truncated, true);
  assert.equal(capped.total, 2);
});

test('§9 三条代码路径：VPS 控制面目录、Linux 执行机节点（含超时 504 与旧节点 409）、本机回环 / Windows 节点打桩', async t => {
  const base = temp(t);
  const home = path.join(base, 'home');
  const conf = path.join(home, '.conf');
  fs.mkdirSync(conf, { recursive: true });

  // ---------- 路径 1：VPS 控制面目录 ----------
  const vpsRepo = path.join(home, 'vps-project');
  gitRepo(vpsRepo, {
    '.gitignore': 'ignored.log\n',
    'src/alpha.js': '1\n',
    'src/beta.js': '2\n',
    '.env': 'NOPE=1\n',
    'keys/id_rsa': 'NOPE\n',
  });
  // 新提交修改 src/beta.js，让它在 git log 最近修改里排在 alpha 前面；再加一个未跟踪文件和被忽略文件
  fs.writeFileSync(path.join(vpsRepo, 'src/beta.js'), '2-updated\n');
  const authorMail = 'dev' + '@' + 'example.invalid';
  execFileSync('git', ['-c', 'user.name=dev', '-c', 'user.email=' + authorMail, 'commit', '-am', 'touch beta'],
    { cwd: vpsRepo, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  fs.writeFileSync(path.join(vpsRepo, 'src/untracked.js'), 'new\n');
  fs.writeFileSync(path.join(vpsRepo, 'ignored.log'), 'ignored\n');

  const vpsFlow = flowFactory({ HOME: home, CONF_DIR: conf }, { noTimers: true });
  t.after(() => vpsFlow._t.saveNow());

  const [vc1, vr1] = await vpsFlow.handle('/flow/project-files', 'GET', new URLSearchParams({ cwd: vpsRepo }), () => ({}), 'console');
  assert.equal(vc1, 200);
  assert.equal(vr1.source, 'git');
  const vpsPaths = vr1.files.map(f => f.path);
  assert.equal(vpsPaths[0], 'src/beta.js'); // git log 最近修改排最前
  assert.ok(vpsPaths.includes('src/untracked.js')); // 含未跟踪
  assert.ok(!vpsPaths.includes('ignored.log')); // 不含忽略文件
  assert.ok(!vpsPaths.some(p => p.includes('.env') || p.includes('id_rsa'))); // 不含私密路径

  // 越界目录（主目录外）与受保护目录（HOME 本身 / 配置目录）拒绝
  const [badOut] = await vpsFlow.handle('/flow/project-files', 'GET', new URLSearchParams({ cwd: base }), () => ({}), 'console');
  assert.equal(badOut, 400);
  const [badHome] = await vpsFlow.handle('/flow/project-files', 'GET', new URLSearchParams({ cwd: home }), () => ({}), 'console');
  assert.equal(badHome, 400);
  const [badConf] = await vpsFlow.handle('/flow/project-files', 'GET', new URLSearchParams({ cwd: conf }), () => ({}), 'console');
  assert.equal(badConf, 400);

  // ---------- 路径 2：执行机节点项目（真实 node-agent 往返 + 旧节点 409 + 超时 504） ----------
  const workerDir = path.join(base, 'worker-node');
  const workerRepo = path.join(base, 'worker-repo');
  fs.mkdirSync(workerDir, { recursive: true });
  gitRepo(workerRepo, {
    'pkg/core.js': 'core\n',
    'pkg/core-utils.js': 'utils\n',
    'tls/server.key': 'secret\n',
  });
  nodeConfig.save(workerDir, {
    ...nodeConfig.defaults(),
    enabled: true,
    isolation: process.platform === 'linux' ? 'bwrap' : 'off', // bwrap 只有 Linux 能存；Windows 上跑这条用例时节点隔离关掉，往返逻辑不变
    name: 'worker-1',
    concurrency: 1,
    projects: [{ id: 'app', label: '执行机项目', path: workerRepo, verify: [], copyIgnored: [], executors: ['codex'] }],
  });

  await vpsFlow.nodes.register({ action: 'add', name: 'worker-1' });
  const linuxWorker = nodeAgent.agent({
    dir: workerDir,
    owner: base,
    hostPlatform: 'linux',
    inspect: () => ({ codex: { installed: true, loggedIn: true } }),
    inspectBox: async () => ({ ok: true }),
    disk: async () => undefined,
    selfCheck: () => [],
    gatewayService: { ensure() {}, stop() {}, status: () => ({ state: 'unconfigured' }) },
    post: (route, body) => vpsFlow.nodes.handle('worker-1', '/node/' + route, body),
  });
  t.after(() => linuxWorker.stop());
  await linuxWorker.step(); // hello + 首次 poll
  assert.equal(vpsFlow.nodes.describe('worker-1').fileList, true);

  const remotePending = vpsFlow.handle('/flow/project-files', 'GET', new URLSearchParams({ node: 'worker-1', project: 'app', q: 'core', limit: '1' }), () => ({}), 'mcp');
  await new Promise(r => setImmediate(r));
  await linuxWorker.step(); // 领取 listChecks 并回 POST /node/file-list
  const [nc1, nr1] = await remotePending;
  assert.equal(nc1, 200);
  assert.equal(nr1.source, 'git');
  assert.equal(nr1.files.length, 1); // 节点侧只回前 limit 条
  assert.equal(nr1.files[0].path, 'pkg/core.js');
  assert.equal(nr1.total, 2);

  // F7：节点会话开在项目子目录 → 按子目录列，路径相对子目录
  const subPending = vpsFlow.handle('/flow/project-files', 'GET', new URLSearchParams({ node: 'worker-1', project: 'app', subdir: 'pkg', q: 'core' }), () => ({}), 'console');
  await new Promise(r => setImmediate(r));
  await linuxWorker.step();
  const [sc, sr] = await subPending;
  assert.equal(sc, 200);
  assert.deepEqual(sr.files.map(f => f.path).sort(), ['core-utils.js', 'core.js']);
  // 越界子目录在控制面就拒，不下发
  const [badSub] = await vpsFlow.handle('/flow/project-files', 'GET', new URLSearchParams({ node: 'worker-1', project: 'app', subdir: '../x' }), () => ({}), 'console');
  assert.equal(badSub, 403);

  // 未登记的节点项目被拒
  const [unregNodeProj] = await vpsFlow.handle('/flow/project-files', 'GET', new URLSearchParams({ node: 'worker-1', project: 'not-exist' }), () => ({}), 'console');
  assert.equal(unregNodeProj, 400);

  // 旧节点（不报 fileList 能力位）→ 409「节点版本太旧，先更新节点」
  await vpsFlow.nodes.register({ action: 'add', name: 'legacy-node' });
  await vpsFlow.nodes.handle('legacy-node', '/node/hello', {
    v: 1, node: 'legacy-node', version: '1', platform: 'linux', sandboxed: 'bwrap',
    concurrency: 1, requiresApproval: false,
    projects: [{ id: 'app', label: '旧项目', path: '/app' }],
    executors: [{ id: 'codex' }],
  });
  const [oldCode, oldBody] = await vpsFlow.handle('/flow/project-files', 'GET', new URLSearchParams({ node: 'legacy-node', project: 'app' }), () => ({}), 'console');
  assert.equal(oldCode, 409);
  assert.equal(oldBody.error, '节点版本太旧，先更新节点');

  // 节点超时 → 504
  const timeoutDir = path.join(base, 'timeout-nodes');
  fs.mkdirSync(timeoutDir, { recursive: true });
  const fastTimeoutNodes = nodeRegistry({
    dir: timeoutDir, jobs: () => [], local: () => null, listTimeoutMs: 40,
    log() {}, save: () => true, beat() {},
  });
  await fastTimeoutNodes.register({ action: 'add', name: 'slow-node' });
  await fastTimeoutNodes.handle('slow-node', '/node/hello', {
    v: 1, node: 'slow-node', version: '1', platform: 'linux', fileList: true,
    concurrency: 1, requiresApproval: false,
    projects: [{ id: 'app', label: '慢项目', path: '/app' }],
    executors: [{ id: 'codex' }],
  });
  await assert.rejects(
    fastTimeoutNodes.fileList('slow-node', 'app', { q: '', limit: 10, kind: 'files' }),
    err => err.status === 504
  );

  // F7 旧节点不认 subdir（回包不带 subdir、照项目根列）→ 控制面只留子目录下的并去掉前缀
  const oldSubDir = path.join(base, 'old-sub-nodes');
  fs.mkdirSync(oldSubDir, { recursive: true });
  const oldSubNodes = nodeRegistry({
    dir: oldSubDir, jobs: () => [], local: () => null, listTimeoutMs: 5000, applySpec: () => null,
    log() {}, save: () => true, beat() {},
  });
  await oldSubNodes.register({ action: 'add', name: 'old-sub' });
  await oldSubNodes.handle('old-sub', '/node/hello', {
    v: 1, node: 'old-sub', version: '1', platform: 'linux', fileList: true,
    concurrency: 1, requiresApproval: false,
    projects: [{ id: 'app', label: '旧节点项目', path: '/app' }],
    executors: [{ id: 'codex' }],
  });
  const oldSubPending = oldSubNodes.fileList('old-sub', 'app', { q: '', limit: 10, kind: 'files', subdir: 'pkg' });
  const oldReply = await oldSubNodes.handle('old-sub', '/node/poll', { v: 1, running: [] });
  const lc = oldReply.listChecks[0];
  assert.equal(lc.subdir, 'pkg');
  await oldSubNodes.handle('old-sub', '/node/file-list', {
    v: 1, id: lc.id, ok: true, total: 3, truncated: false, source: 'git',
    files: [{ path: 'pkg/core.js', score: 1 }, { path: 'README.md', score: 2 }, { path: 'pkg/a/b.js', score: 3 }],
  });
  const oldSubRes = await oldSubPending;
  assert.deepEqual(oldSubRes.files.map(f => f.path), ['core.js', 'a/b.js']);

  // ---------- 路径 3：本机回环 / Windows 节点项目（process.platform 打桩 win32 + 中文文件名 + 路径分隔 /） ----------
  const loopConf = path.join(base, 'loop-conf');
  const winNodeDir = path.join(base, 'win-node');
  const winRepo = path.join(base, '中文仓库');
  const fakeWinBin = path.join(base, 'win-bin');
  fs.mkdirSync(loopConf, { recursive: true });
  fs.mkdirSync(winNodeDir, { recursive: true });
  fs.mkdirSync(fakeWinBin, { recursive: true });

  // 在临时 PATH 里放 git.exe 软链接指向真实 git，让 win32 分支的 gitBinary() 和 process.env 在 Linux 上完整跑通
  // 真在 Windows 上跑时 PATH 里本来就有 git.exe，不用做软链接
  if (process.platform !== 'win32') {
    const realGit = execFileSync('which', ['git'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }).trim();
    fs.symlinkSync(realGit, path.join(fakeWinBin, 'git.exe'));
  }

  gitRepo(winRepo, {
    '文档/验收说明.md': '# 验收\n',
    'src/模块/主入口.js': 'export {};\n',
    '.env.win': 'HIDDEN=1\n',
  });
  nodeConfig.save(winNodeDir, {
    ...nodeConfig.defaults(),
    enabled: true,
    isolation: 'off',
    name: 'home-pc',
    concurrency: 1,
    projects: [{ id: 'win-demo', label: '本机中文项目', path: winRepo, verify: [], copyIgnored: [], executors: ['codex'] }],
  });

  const loopFlow = flowFactory({
    HOME: home, CONF_DIR: loopConf,
    edition: 'loop', localControl: true,
  }, { noTimers: true });
  t.after(() => loopFlow._t.saveNow());
  const defaultNodeName = loopFlow.cfg().defaultNode || 'home-pc';
  if (defaultNodeName !== 'home-pc') {
    nodeConfig.save(winNodeDir, { ...nodeConfig.read(winNodeDir), name: defaultNodeName });
  }
  await loopFlow.nodes.register({ action: 'add', name: defaultNodeName });

  const origPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  const origPath = process.env.PATH;
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
  process.env.PATH = fakeWinBin + path.delimiter + origPath;
  t.after(() => {
    Object.defineProperty(process, 'platform', origPlatform);
    process.env.PATH = origPath;
  });

  const winWorker = nodeAgent.agent({
    dir: winNodeDir,
    owner: base,
    hostPlatform: 'win32',
    inspect: () => ({ codex: { installed: true, loggedIn: true } }),
    inspectIsolation: () => ({ items: [] }),
    disk: async () => undefined,
    selfCheck: () => [],
    gatewayService: { ensure() {}, stop() {}, status: () => ({ state: 'unconfigured' }) },
    post: (route, body) => loopFlow.nodes.handle(defaultNodeName, '/node/' + route, body),
  });
  t.after(() => winWorker.stop());
  await winWorker.step();

  const winPending = loopFlow.handle('/flow/project-files', 'GET', new URLSearchParams({ cwd: winRepo, q: '验收' }), () => ({}), 'console');
  await new Promise(r => setImmediate(r));
  await winWorker.step();
  const [wc, wr] = await winPending;
  assert.equal(wc, 200);
  assert.equal(wr.source, 'git');
  assert.deepEqual(wr.files, [{ path: '文档/验收说明.md', score: 1 }]);
  assert.ok(wr.files.every(f => !f.path.includes('\\')));

  // 回环本机下访问未在节点开放的目录 → 拒绝
  const [unopenC] = await loopFlow.handle('/flow/project-files', 'GET', new URLSearchParams({ cwd: vpsRepo }), () => ({}), 'console');
  assert.equal(unopenC, 400);
});

test('§11 MCP：tools/list 暴露 project_files 与 status，调用转发到 POST /flow/act', async () => {
  const mcp = loadMcpHarness((method, route, body) => {
    if (method === 'POST' && route === '/flow/act') {
      return { status: 200, data: { forwarded: body.action, body } };
    }
    return { status: 404, data: { error: 'unexpected route' } };
  });

  const first = (await mcp.rpc('tools/list')).result;
  const second = first.nextCursor ? (await mcp.rpc('tools/list', { cursor: first.nextCursor })).result : { tools: [] };
  const listed = [...first.tools, ...second.tools];
  const pfTool = listed.find(t => t.name === 'project_files');
  const stTool = listed.find(t => t.name === 'status');
  assert.ok(pfTool, 'tools/list 应包含 project_files');
  assert.ok(stTool, 'tools/list 应包含 status');
  assert.match(pfTool.description, /何时用/);
  assert.match(pfTool.description, /何时不要用/);
  assert.match(stTool.description, /何时用/);
  assert.match(stTool.description, /何时不要用/);

  const pfRes = JSON.parse(await mcp.mod.call(1, 'project_files', { node: 'w1', project: 'app', q: 'flow', limit: 20 }));
  assert.equal(pfRes.forwarded, 'project-files');
  assert.equal(mcp.requests[0].method, 'POST');
  assert.equal(mcp.requests[0].path, '/flow/act');
  assert.equal(mcp.requests[0].body.action, 'project-files');
  assert.equal(mcp.requests[0].body.node, 'w1');
  assert.equal(mcp.requests[0].body.project, 'app');

  const stRes = JSON.parse(await mcp.mod.call(2, 'status', { job: 'j-42' }));
  assert.equal(stRes.forwarded, 'status');
  assert.equal(mcp.requests[1].method, 'POST');
  assert.equal(mcp.requests[1].path, '/flow/act');
  assert.equal(mcp.requests[1].body.action, 'status');
  assert.equal(mcp.requests[1].body.job, 'j-42');
});
