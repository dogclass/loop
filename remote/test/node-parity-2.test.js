'use strict';
const { gitRepo } = require('./helpers/git-fixture.js');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const makePicker = require('../flow-model.js');
const proto = require('../node-proto.js');
const makeFlow = require('../flow.js');
const { agent } = require('../../local/node-agent.js');
const settings = require('../../local/node-config.js');
const { probeModels } = require('../../local/node-executor.js');

const write = (d, n, data) => {
  const f = path.join(d, n);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, data);
};

function makeRepo(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(process.platform === 'win32' ? os.homedir() : os.tmpdir(), 'np2-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const repo = path.join(root, 'repo');
  const home = path.join(root, 'home');
  const conf = path.join(root, 'conf');
  const nodeDir = path.join(root, 'node');
  for (const d of [repo, home, conf, nodeDir]) fs.mkdirSync(d, { recursive: true });
  const git = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trimEnd();
  gitRepo(repo, { 'app.js': 'module.exports = 1;\n' },
    { message: 'init', name: 'tester', emailUser: 'tester', localAuthor: true, autocrlf: false });
  return { root, repo, home, conf, nodeDir, git };
}

test('第1项：节点报模型列表与能力标记，自动选档、级联升档(retries=0)、看图档、返工升档、列表变化重发 hello 与旧节点提示', async t => {
  const env = makeRepo(t);
  // 1) 共用模型解析、归类与上报摘要/还原
  assert.equal(typeof makePicker.parseModels, 'function');
  assert.equal(typeof makePicker.classifyModel, 'function');
  assert.equal(typeof makePicker.summarizeModels, 'function');
  assert.equal(typeof makePicker.expandModels, 'function');
  assert.equal(typeof probeModels, 'function');

  const codexCache = {
    models: [
      { slug: 'gpt-5-mini', display_name: 'GPT-5 Mini', visibility: 'list', description: 'Fast and affordable', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }] },
      { slug: 'gpt-5-codex', display_name: 'GPT-5 Codex', visibility: 'list', description: 'Everyday balanced coding', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }] },
      { slug: 'gpt-5-pro', display_name: 'GPT-5 Pro', visibility: 'list', description: 'Most capable for complex tasks', supported_reasoning_levels: [{ effort: 'medium' }, { effort: 'high' }, { effort: 'xhigh' }] },
      { slug: 'gpt-5-vision', display_name: 'GPT-5 Vision', visibility: 'list', description: 'Visual computer use', supported_reasoning_levels: [{ effort: 'medium' }] },
      { slug: 'gpt-5-old', display_name: 'Old', visibility: 'list', description: 'Previous generation balanced coding', supported_reasoning_levels: [{ effort: 'medium' }] },
    ],
  };
  write(env.home, '.codex/models_cache.json', JSON.stringify(codexCache));
  const probed = await probeModels('codex', process.execPath, env.nodeDir, env.home, false, undefined, async () => ({ code: 0, stdout: Buffer.from('') }));
  assert.deepEqual(probed.models, ['gpt-5-mini', 'gpt-5-codex', 'gpt-5-pro', 'gpt-5-vision', 'gpt-5-old']);
  assert.equal(probed.modelCaps['gpt-5-vision'].tier, 'vision');
  assert.equal(probed.modelCaps['gpt-5-old'].old, true);
  assert.deepEqual(probed.modelCaps['gpt-5-codex'].efforts, ['low', 'medium', 'high']);
  // 不含原始 desc 或敏感信息
  assert.equal(probed.modelCaps['gpt-5-vision'].desc, undefined);

  // 2) 控制面接管节点报的模型列表并走同一套 picker
  const f = makeFlow({ HOME: env.home, CONF_DIR: env.conf }, { offlineExecutors: true });
  t.after(() => f._t.saveNow());
  const reg = await f.nodes.register({ action: 'add', name: 'worker-1' });
  const hello = {
    v: 1, node: 'worker-1', version: process.version, platform: 'linux', sandboxed: 'bwrap',
    concurrency: 2, requiresApproval: false, protection: true, accountSlots: true, lockCheck: true,
    executors: [{ id: 'codex', models: probed.models, modelCaps: probed.modelCaps }],
    projects: [{ id: 'demo', label: 'Demo', path: env.repo }],
  };
  assert.doesNotThrow(() => proto.checkHello(hello));
  await f.nodes.handle('worker-1', '/node/hello', hello);

  // 2a) 自动选档 + 级联先用轻档，且下发给节点的 spec.retries === 0
  f.cfg().verify['node:worker-1/demo'] = 'npm test';
  const [c1, j1] = await f.handle('/flow/jobs', 'POST', new URLSearchParams(), () => ({
    node: 'worker-1', project: 'demo', executor: 'codex', mode: 'write',
    prompt: '请修复一个中等复杂度的模块逻辑并补充测试', title: '级联单',
  }), 'console');
  assert.equal(c1, 200, j1.error);
  assert.equal(j1.model, 'gpt-5-mini');
  assert.equal(j1.effort, 'low');
  assert.equal(j1.pick.level, 'light');
  const poll1 = await f.nodes.handle('worker-1', '/node/poll', { v: 1, running: [] });
  assert.equal(poll1.jobs.length, 1);
  assert.equal(poll1.jobs[0].retries, 0);

  // 2b) 看图档（只读不触发级联，需求含截图）
  const [c2, j2] = await f.handle('/flow/jobs', 'POST', new URLSearchParams(), () => ({
    node: 'worker-1', project: 'demo', executor: 'codex', mode: 'read',
    prompt: '请看这张 screenshot.png 截图里的布局问题', title: '看图单',
  }), 'console');
  assert.equal(c2, 200, j2.error);
  assert.equal(j2.model, 'gpt-5-vision');
  assert.equal(j2.pick.level, 'vision');

  // 2c) 返工升档（上一单验收没过 → 先加强度到 high，再升档到 heavy）
  const job1 = f._t.jobs().find(x => x.id === j1.id);
  job1.status = 'failed';
  job1.pick.level = 'mid';
  job1.model = 'gpt-5-codex';
  job1.effort = 'medium';
  const [c3, j3] = await f.handle('/flow/jobs', 'POST', new URLSearchParams(), () => ({
    node: 'worker-1', project: 'demo', executor: 'codex', mode: 'write', verify: 'npm test',
    prompt: '返工修复', title: '返工单', up: job1.id, upWhy: '验收没过',
  }), 'console');
  assert.equal(c3, 200, j3.error);
  assert.equal(j3.model, 'gpt-5-codex');
  assert.equal(j3.effort, 'high');

  // 2d) 派单预览也支持节点模型列表
  const [cp, prev] = await f.handle('/flow/pick-preview', 'POST', new URLSearchParams(), () => ({
    node: 'worker-1', project: 'demo', executor: 'codex', mode: 'read',
    prompt: '请看 screenshot.png 界面走查',
  }), 'console');
  assert.equal(cp, 200, prev.error);
  assert.equal(prev.model, 'gpt-5-vision');

  // 3) 旧节点未报模型列表 → 照旧用默认模型，并在进展里提示
  await f.nodes.register({ action: 'add', name: 'old-worker' });
  await f.nodes.handle('old-worker', '/node/hello', {
    v: 1, node: 'old-worker', version: 'v18.0.0', platform: 'linux', sandboxed: 'bwrap',
    concurrency: 1, requiresApproval: false,
    executors: [{ id: 'codex' }],
    projects: [{ id: 'demo', label: 'Demo', path: env.repo }],
  });
  const [cOld, jOld] = await f.handle('/flow/jobs', 'POST', new URLSearchParams(), () => ({
    node: 'old-worker', project: 'demo', executor: 'codex', mode: 'read',
    prompt: '分析一下代码结构', title: '旧节点单',
  }), 'console');
  assert.equal(cOld, 200, jOld.error);
  assert.equal(jOld.model, '');
  const oldFull = f._t.jobs().find(x => x.id === jOld.id);
  assert.match(oldFull.log, /节点没报模型列表，用默认模型/);

  // 4) 节点端：模型列表变化时自动重发 hello
  const cfg = {
    name: 'worker-1', enabled: true, isolation: 'off', concurrency: 1,
    executors: Object.fromEntries(settings.ids.map(id => [id, { bin: id === 'codex' ? process.execPath : '' }])),
    projects: [{ id: 'demo', label: 'Demo', path: env.repo, verify: ['npm test'], copyIgnored: [], copyUntracked: true, executors: ['codex'] }],
  };
  settings.save(env.nodeDir, cfg);
  let nowMs = 1000000;
  let curModels = ['gpt-5-mini'];
  const hellos = [];
  const a = agent({
    dir: env.nodeDir, token: reg.token, hostPlatform: 'linux',
    now: () => nowMs, modelRefreshMs: 60000,
    gatewayService: { ensure() {}, status: () => ({ state: 'unconfigured' }), routes: () => null, stop() {}, dir: env.nodeDir },
    inspect: async () => ({
      codex: { installed: true, loggedIn: true, models: [...curModels], modelCaps: Object.fromEntries(curModels.map(id => [id, { tier: 'light' }])) },
    }),
    post: async (route, body) => {
      if (route === 'hello') { hellos.push(body); return { v: 1, leaseMs: 90000, pollMs: 25000 }; }
      if (route === 'poll') return { v: 1, jobs: [], cancel: [], apply: [] };
      return { ok: true };
    },
  });
  await a.step();
  assert.equal(hellos.length, 1);
  assert.deepEqual(hellos[0].executors[0].models, ['gpt-5-mini']);
  curModels = ['gpt-5-mini', 'gpt-5-pro'];
  nowMs += 65000;
  await a.step();
  assert.equal(hellos.length, 2);
  assert.deepEqual(hellos[1].executors[0].models, ['gpt-5-mini', 'gpt-5-pro']);
  a.stop();
});

test('第2项：节点写单开工前附项目规矩与现状（顺序同 VPS），有 AGENTS.md 不附，且不越出副本止步目录', async t => {
  const ctxMod = require('../flow-context.js');
  const { runJob } = require('../../local/node-work.js');
  assert.equal(typeof ctxMod.attach, 'function');

  const env = makeRepo(t);
  // 副本外上级目录放一个假 CLAUDE.md，验证 stopAt 会止步
  write(env.root, 'CLAUDE.md', '## 红线\n外层禁止泄漏规则\n');
  write(env.repo, 'CLAUDE.md', '# 项目说明\n\n## 红线\n所有状态必须原子写入，禁止新增依赖。\n\n## 背景\n这里不是规矩。\n');
  write(env.repo, 'NEXT_STEPS.md', [
    '支付对账模块目前已完成首轮联调，后续还要补异常重试与对账单导出。',
    '登录缓存和令牌刷新模块目前采用本地内存表，重构调度队列时需要注意并发锁与状态一致性。',
    '图表样式和主题配色将在下个季度统一改造。',
  ].join('\n\n'));
  env.git('add', '.');
  env.git('commit', '-qm', 'add docs');

  const seenPrompts = [];
  const events = [];
  const project = { id: 'demo', label: 'Demo', path: env.repo, verify: ['node -e "0"'], copyIgnored: [], copyUntracked: true, executors: ['codex'] };
  const config = {
    name: 'worker-1', enabled: true, isolation: 'off', concurrency: 1,
    executors: Object.fromEntries(settings.ids.map(id => [id, { bin: process.execPath }])),
    projects: [project],
  };
  const basePrompt = '重构调度队列并发锁与状态一致性\n\n## 开工前先看（工作流自动附上）\n### 验收\n合并前会在副本里跑 `node -e "0"`，退出码不是 0 会退回让你改。做完请自己先跑一遍。';
  const spec = {
    v: 1, id: 'ctx-1', attempt: 1, project: 'demo', subdir: '', mode: 'write',
    executor: 'codex', model: '', effort: '', account: '', prompt: basePrompt,
    verify: '', retries: 0, timeouts: { runMs: 10000, verifyMs: 10000 }, title: '上下文测试',
  };
  const r1 = await runJob({
    dir: env.nodeDir, spec, project, config,
    emit: e => events.push(e),
    execute: async ({ prompt, state }) => { seenPrompts.push(prompt); state.answer = 'ok'; },
  });
  assert.equal(r1.status, 'ok', r1.error);
  const p1 = seenPrompts[0];
  assert.match(p1, /### 这个项目的规矩（摘自 CLAUDE\.md，必须遵守）/);
  assert.match(p1, /所有状态必须原子写入/);
  assert.match(p1, /### 和这单相关的现状（摘自 NEXT_STEPS\.md）/);
  assert.match(p1, /重构调度队列/);
  // 顺序同 VPS：项目规矩 → 现状说明 → 验收
  assert.ok(p1.indexOf('### 这个项目的规矩') < p1.indexOf('### 和这单相关的现状'));
  assert.ok(p1.indexOf('### 和这单相关的现状') < p1.indexOf('### 验收'));
  assert.ok(!p1.includes('外层禁止泄漏规则'));
  assert.ok(events.some(e => e.kind === 'log' && /附上了开工前须知：项目规矩、现状说明/.test(e.text)));

  // 仓库有 AGENTS.md 时不附 CLAUDE.md 规矩
  write(env.repo, 'AGENTS.md', '# Agents\n');
  env.git('add', 'AGENTS.md');
  env.git('commit', '-qm', 'add agents');
  seenPrompts.length = 0;
  const r2 = await runJob({
    dir: env.nodeDir, spec: { ...spec, id: 'ctx-2' }, project, config,
    execute: async ({ prompt, state }) => { seenPrompts.push(prompt); state.answer = 'ok'; },
  });
  assert.equal(r2.status, 'ok', r2.error);
  assert.ok(!seenPrompts[0].includes('### 这个项目的规矩'));
  assert.match(seenPrompts[0], /### 和这单相关的现状/);

  // 删掉仓库自己的 CLAUDE.md 和 AGENTS.md 后，stopAt 防止读到外层的 CLAUDE.md
  fs.unlinkSync(path.join(env.repo, 'CLAUDE.md'));
  fs.unlinkSync(path.join(env.repo, 'AGENTS.md'));
  env.git('add', '-A');
  env.git('commit', '-qm', 'rm docs');
  assert.equal(ctxMod.rulesOf(env.repo, env.repo), '');
});

test('第3项(上)：节点副本默认带未跟踪未忽略新文件，且可显式关闭', async t => {
  const cli = require('../../local/node-cli.js');
  const { runJob } = require('../../local/node-work.js');
  const env = makeRepo(t);
  write(env.repo, '.gitignore', 'ignored.txt\n');
  env.git('add', '.gitignore');
  env.git('commit', '-qm', 'ignore');
  write(env.repo, 'new-untracked.txt', 'hello-untracked\n');
  write(env.repo, 'ignored.txt', 'should-not-copy\n');

  // 1) node-config 默认 copyUntracked 为 true，显式 false 时保留 false
  const baseCfg = {
    name: 'worker-u', enabled: true, isolation: 'off', concurrency: 1,
    executors: Object.fromEntries(settings.ids.map(id => [id, { bin: process.execPath }])),
    projects: [{ id: 'demo', label: 'Demo', path: env.repo, verify: [], copyIgnored: [], executors: ['codex'] }],
  };
  const vDefault = settings.validate(baseCfg, env.nodeDir);
  assert.equal(vDefault.projects[0].copyUntracked, true);
  const vOff = settings.validate({ ...baseCfg, projects: [{ ...baseCfg.projects[0], copyUntracked: false }] }, env.nodeDir);
  assert.equal(vOff.projects[0].copyUntracked, false);

  // 2) node-cli project add 默认带未跟踪新文件，--no-untracked 显式关闭
  const cliDir = path.join(env.root, 'cli');
  fs.mkdirSync(cliDir, { recursive: true });
  await cli.main(['--dir', cliDir, 'project', 'add', 'p1', env.repo], () => {});
  assert.equal(settings.read(cliDir).projects.find(p => p.id === 'p1').copyUntracked, true);
  await cli.main(['--dir', cliDir, 'project', 'add', 'p2', env.repo, '--no-untracked'], () => {});
  assert.equal(settings.read(cliDir).projects.find(p => p.id === 'p2').copyUntracked, false);

  // 3) runJob 不显式传 copyUntracked 时默认带未跟踪未忽略新文件、不带被忽略文件
  let sawUntracked = false, sawIgnored = false;
  const spec = {
    v: 1, id: 'ut-1', attempt: 1, project: 'demo', subdir: '', mode: 'read',
    executor: 'codex', model: '', effort: '', account: '', prompt: 'check',
    verify: '', retries: 0, timeouts: { runMs: 10000, verifyMs: 10000 }, title: '未跟踪测试',
  };
  const r = await runJob({
    dir: env.nodeDir, spec, project: { id: 'demo', label: 'Demo', path: env.repo, verify: [], copyIgnored: [], executors: ['codex'] },
    config: vDefault,
    execute: async ({ cwd, state }) => {
      sawUntracked = fs.existsSync(path.join(cwd, 'new-untracked.txt'));
      sawIgnored = fs.existsSync(path.join(cwd, 'ignored.txt'));
      state.answer = 'ok';
    },
  });
  assert.equal(r.status, 'ok', r.error);
  assert.equal(sawUntracked, true);
  assert.equal(sawIgnored, false);
});

test('第4项：验收打回重做提示三处一致（含工作流规则、合并红线提醒、已确认影响面），且兼容旧节点与窗口签名', async t => {
  const red = require('../redlines.js');
  const { runJob } = require('../../local/node-work.js');
  assert.equal(typeof red.mergeReminders, 'function');

  const env = makeRepo(t);
  write(env.repo, '.vpsc/redlines.json', JSON.stringify({
    version: 1,
    remind: ['全局红线提醒A'],
    rules: [
      { id: 'r1', title: '规则1', paths: ['app.js'], keywords: ['核心'], impact: true, remind: '命中规则1提醒' },
      { id: 'r2', title: '规则2', paths: ['extra.js'], remind: '命中规则2提醒' },
    ],
  }));
  env.git('add', '.');
  env.git('commit', '-qm', 'redlines');

  const f = makeFlow({ HOME: env.home, CONF_DIR: env.conf }, { offlineExecutors: true });
  t.after(() => f._t.saveNow());
  await f.nodes.register({ action: 'add', name: 'w-redo' });
  await f.nodes.register({ action: 'add', name: 'w-old' });
  const redSource = red.source(env.repo);

  // 新节点声明 redoPrompt: true
  await f.nodes.handle('w-redo', '/node/hello', {
    v: 1, node: 'w-redo', version: process.version, platform: 'linux', sandboxed: 'bwrap',
    concurrency: 1, requiresApproval: false, protection: true, accountSlots: true, lockCheck: true, redoPrompt: true,
    executors: [{ id: 'codex', models: ['gpt-5-codex'], modelCaps: { 'gpt-5-codex': { tier: 'mid' } } }],
    projects: [{ id: 'demo', label: 'Demo', path: env.repo, redlines: redSource }],
  });
  // 旧节点不声明 redoPrompt
  await f.nodes.handle('w-old', '/node/hello', {
    v: 1, node: 'w-old', version: 'v18.0.0', platform: 'linux', sandboxed: 'bwrap',
    concurrency: 1, requiresApproval: false,
    executors: [{ id: 'codex' }],
    projects: [{ id: 'demo', label: 'Demo', path: env.repo, redlines: redSource }],
  });

  // 派单给新节点（命中 r1 需要影响面，先模拟已确认影响面）
  const [cNew, jNew] = await f.handle('/flow/jobs', 'POST', new URLSearchParams(), () => ({
    node: 'w-redo', project: 'demo', executor: 'codex', mode: 'write', verify: 'node check.js',
    prompt: '修改核心逻辑', title: '重做提示单', retries: 1,
  }), 'console');
  assert.equal(cNew, 200, jNew.error);
  const fullNew = f._t.jobs().find(x => x.id === jNew.id);
  fullNew.impact = { text: '只改 app.js 和 extra.js', by: 'imp1', at: Date.now(), approvedAt: Date.now() };
  fullNew.status = 'queued';
  const pollNew = await f.nodes.handle('w-redo', '/node/poll', { v: 1, running: [] });
  const specNew = pollNew.jobs[0];
  assert.ok(specNew.retryPrompt);
  assert.match(specNew.retryPrompt.rules, /工作流规则/);
  assert.match(specNew.retryPrompt.remind, /全局红线提醒A/);
  assert.match(specNew.retryPrompt.remind, /命中规则1提醒/);
  assert.match(specNew.retryPrompt.impact, /已确认的影响面说明/);
  assert.match(specNew.retryPrompt.impact, /只改 app\.js 和 extra\.js/);
  // retryPrompt 纳入 specHash 签名
  const h1 = proto.specHash(specNew);
  const h2 = proto.specHash({ ...specNew, retryPrompt: { ...specNew.retryPrompt, rules: 'changed' } });
  assert.notEqual(h1, h2);

  // 旧节点不收到 retryPrompt
  const [cOld, jOld] = await f.handle('/flow/jobs', 'POST', new URLSearchParams(), () => ({
    node: 'w-old', project: 'demo', executor: 'codex', mode: 'write', verify: 'node check.js',
    prompt: '普通改动', title: '旧节点单', retries: 1,
  }), 'console');
  assert.equal(cOld, 200, jOld.error);
  const pollOld = await f.nodes.handle('w-old', '/node/poll', { v: 1, running: [] });
  assert.equal(pollOld.jobs[0].retryPrompt, undefined);

  // 节点端跑两轮：第 1 轮改动 extra.js（触发 r2），验收失败进入第 2 轮，第 2 轮 prompt 含工作流规则 + 合并后的两条红线提醒 + 影响面
  const prompts = [];
  let verifyCalls = 0;
  const project = { id: 'demo', label: 'Demo', path: env.repo, verify: ['node check.js'], copyIgnored: [], copyUntracked: true, executors: ['codex'] };
  const config = {
    name: 'w-redo', enabled: true, isolation: 'off', concurrency: 1,
    executors: Object.fromEntries(settings.ids.map(id => [id, { bin: process.execPath }])),
    projects: [project],
  };
  const r = await runJob({
    dir: env.nodeDir, spec: specNew, project, config,
    execute: async ({ cwd, prompt, state }) => {
      prompts.push(prompt);
      write(cwd, 'extra.js', 'module.exports = 2;\n');
      state.answer = 'done';
    },
    verifyRun: async () => {
      verifyCalls++;
      // 第 1 次起点验收通过，第 2 次首轮验收失败，第 3 次重做后通过
      if (verifyCalls === 2) return { code: 1, stdout: Buffer.from('fail detail'), stderr: Buffer.from('') };
      return { code: 0, stdout: Buffer.from('ok'), stderr: Buffer.from('') };
    },
  });
  assert.equal(r.status, 'ok', r.error);
  assert.equal(prompts.length, 2);
  const p2 = prompts[1];
  assert.match(p2, /验收命令 `node check\.js` 没通过/);
  assert.match(p2, /工作流规则/);
  assert.match(p2, /全局红线提醒A/);
  assert.match(p2, /命中规则1提醒/);
  assert.match(p2, /命中规则2提醒/);
  assert.match(p2, /已确认的影响面说明[\s\S]*只改 app\.js 和 extra\.js/);
  // 全局红线提醒不重复出现
  assert.equal(p2.split('全局红线提醒A').length - 1, 1);
});

test('第3项(中下)：默认带入依赖目录且不进补丁，拦截链出项目外的依赖，Linux bwrap 只读挂与缓存 tmpfs，Windows grantWork ACL 只读', async t => {
  const sandbox = require('../sandbox.js');
  const linuxBox = require('../../local/linux-box.js');
  const winAccount = require('../../local/win-box/account.js');
  const cli = require('../../local/node-cli.js');
  const { runJob } = require('../../local/node-work.js');

  assert.deepEqual(sandbox.DEP_DIRS, ['node_modules', '.venv', 'venv', 'vendor', 'target']);
  assert.deepEqual(sandbox.RO_DEPS, ['node_modules', '.venv', 'venv']);
  assert.deepEqual(sandbox.DEP_CACHES, ['.cache', '.vite', '.vite-temp']);
  assert.equal(typeof winAccount.grantWork, 'function');
  assert.equal(typeof winAccount.grantReadOnly, 'function');

  const env = makeRepo(t);
  write(env.repo, '.gitignore', 'node_modules/\ntarget/\n');
  env.git('add', '.gitignore');
  env.git('commit', '-qm', 'ignore deps');
  write(env.repo, 'node_modules/pkg/index.js', 'module.exports = "dep-ok";\n');
  write(env.repo, 'target/out.bin', 'build-artifact');

  // 1) CLI：默认 copyDeps 'auto'（用得上才带），--deps 有就带，--no-deps 不带
  const cliDir = path.join(env.root, 'cli-deps');
  fs.mkdirSync(cliDir, { recursive: true });
  await cli.main(['--dir', cliDir, 'project', 'add', 'd1', env.repo], () => {});
  assert.equal(settings.read(cliDir).projects.find(p => p.id === 'd1').copyDeps, 'auto');
  await cli.main(['--dir', cliDir, 'project', 'add', 'd3', env.repo, '--deps'], () => {});
  assert.equal(settings.read(cliDir).projects.find(p => p.id === 'd3').copyDeps, true);
  await cli.main(['--dir', cliDir, 'project', 'add', 'd2', env.repo, '--no-deps'], () => {});
  assert.equal(settings.read(cliDir).projects.find(p => p.id === 'd2').copyDeps, false);

  // 2) 设成「有就带」：依赖目录带入副本，执行者可见，且不进入补丁（即使执行者改动了 .gitignore）
  let sawDep = '', sawTarget = false;
  const project = { id: 'demo', label: 'Demo', path: env.repo, verify: [], copyIgnored: [], copyUntracked: true, copyDeps: true, executors: ['codex'] };
  const config = {
    name: 'worker-d', enabled: true, isolation: 'off', concurrency: 1,
    executors: Object.fromEntries(settings.ids.map(id => [id, { bin: process.execPath }])),
    projects: [project],
  };
  const spec = {
    v: 1, id: 'dep-1', attempt: 1, project: 'demo', subdir: '', mode: 'write',
    executor: 'codex', model: '', effort: '', account: '', prompt: 'use dep',
    verify: '', retries: 0, timeouts: { runMs: 10000, verifyMs: 10000 }, title: '依赖测试',
  };
  const r = await runJob({
    dir: env.nodeDir, spec, project, config,
    execute: async ({ cwd, state }) => {
      sawDep = fs.readFileSync(path.join(cwd, 'node_modules/pkg/index.js'), 'utf8');
      sawTarget = fs.existsSync(path.join(cwd, 'target/out.bin'));
      write(cwd, '.gitignore', ''); // 就算清掉 .gitignore，依赖也不能进补丁
      write(cwd, 'app.js', 'module.exports = 2;\n');
      state.answer = 'ok';
    },
  });
  assert.equal(r.status, 'ok', r.error);
  assert.match(sawDep, /dep-ok/);
  assert.equal(sawTarget, true);
  assert.ok(r.files.some(f => f.path === 'app.js'));
  assert.ok(!r.files.some(f => f.path.startsWith('node_modules/') || f.path.startsWith('target/')));

  // 3) 链到项目外的依赖目录必须被拦下
  const outside = path.join(env.root, 'outside-venv');
  fs.mkdirSync(outside, { recursive: true });
  write(outside, 'a.txt', 'x');
  fs.symlinkSync(outside, path.join(env.repo, '.venv'), process.platform === 'win32' ? 'junction' : 'dir'); // Windows 普通账户建不了符号链接，用目录联接
  const rLink = await runJob({
    dir: env.nodeDir, spec: { ...spec, id: 'dep-link' }, project, config,
    execute: async ({ state }) => { state.answer = 'ok'; },
  });
  assert.equal(rLink.status, 'failed');
  assert.match(rLink.error, /依赖目录 \.venv 链到了项目外/);
  fs.unlinkSync(path.join(env.repo, '.venv'));

  // 4) Linux bwrap 命令给只读依赖加 --ro-bind，并给 node_modules 缓存目录挂 --tmpfs
  if (process.platform === 'linux') {
    const jobDir = path.join(env.root, 'box-job');
    const work = path.join(jobDir, 'copy');
    const home = path.join(jobDir, 'home');
    fs.mkdirSync(path.join(work, 'node_modules'), { recursive: true });
    fs.mkdirSync(path.join(work, 'venv'), { recursive: true });
    fs.mkdirSync(home, { recursive: true });
    const box = await linuxBox.prepare({
      state: env.nodeDir, executor: 'codex', jobDir, work, home,
      read: false, sensitive: () => false, vars: {}, roDeps: ['node_modules', 'venv'],
    });
    const [, args, close] = await linuxBox.command(box, '/bin/true', [], { cwd: work, verify: true });
    await close();
    const hasPair = (flag, a, b) => args.some((v, i) => v === flag && args[i + 1] === a && (b === undefined || args[i + 2] === b));
    assert.ok(hasPair('--ro-bind', path.join(work, 'node_modules'), '/work/node_modules'));
    assert.ok(hasPair('--ro-bind', path.join(work, 'venv'), '/work/venv'));
    for (const c of sandbox.DEP_CACHES) {
      assert.ok(hasPair('--tmpfs', '/work/node_modules/' + c), 'missing tmpfs ' + c);
    }
  }

  // 5) Windows grantWork：先授副本 M，再将只读依赖收紧为 RX，并放行 node_modules 缓存子目录 M（不碰真项目）
  const winWork = path.join(env.root, 'win-work');
  fs.mkdirSync(path.join(winWork, 'node_modules'), { recursive: true });
  fs.mkdirSync(path.join(winWork, '.venv'), { recursive: true });
  const icaclsCalls = [];
  await winAccount.grantWork(winWork, ['node_modules', '.venv'], async (bin, args) => {
    icaclsCalls.push({ bin, args });
    return { code: 0, stdout: Buffer.from(''), stderr: Buffer.from('') };
  }, 'TESTHOST');
  assert.ok(icaclsCalls.some(c => c.args[0] === winWork && c.args.includes('TESTHOST\\vpsc-runner:(OI)(CI)M')));
  assert.ok(icaclsCalls.some(c => c.args[0] === path.join(winWork, 'node_modules') && c.args.includes('/inheritance:d')));
  assert.ok(icaclsCalls.some(c => c.args[0] === path.join(winWork, 'node_modules') && c.args.includes('TESTHOST\\vpsc-runner:(OI)(CI)RX')));
  assert.ok(icaclsCalls.some(c => c.args[0] === path.join(winWork, '.venv') && c.args.includes('TESTHOST\\vpsc-runner:(OI)(CI)RX')));
  for (const c of sandbox.DEP_CACHES) {
    assert.ok(icaclsCalls.some(x => x.args[0] === path.join(winWork, 'node_modules', c) && x.args.includes('TESTHOST\\vpsc-runner:(OI)(CI)M')));
  }
});

test('第6项：没认出的报错恢复脱敏摘要（剥离密钥/邮箱/JSON报文体/URL查询串，<=200字），三处进日志、周报与心跳提醒，兼容新旧控制面', async t => {
  const priv = require('../flow-private-output.js');
  const { recovery } = require('../flow-recovery.js');
  const { runJob } = require('../../local/node-work.js');
  const beatMod = require('../flow-beat.js');
  assert.equal(typeof priv.sanitizeError, 'function');

  // 1) sanitizeError 剥离私钥、JSON 报文体、URL 查询串、邮箱、令牌、密钥，保留错误要点 <= 200 字
  const fakeEmail = 'dev' + '@' + 'example.invalid';
  const fakeTok = 'sk' + '-' + 'x'.repeat(20);
  const fakePem = ['-----', 'BEGIN PRIVATE ', 'KEY-----'].join('') + '\nMIIEvQIBADANBgkqhkiG9w0\n' + ['-----', 'END PRIVATE ', 'KEY-----'].join('');
  const rawErr = [
    'POST https://api.example.invalid/v1/runs?key=topval&sig=abc123 failed',
    '{"error":{"message":"internal upstream detail","user":"' + fakeEmail + '"}}',
    fakePem,
    'Bearer ' + fakeTok,
    'RuntimeError: sandbox worker crashed on stage 2',
  ].join('\n');
  const clean = priv.sanitizeError(rawErr);
  assert.ok(clean.length > 0 && clean.length <= 200, clean);
  assert.match(clean, /RuntimeError: sandbox worker crashed on stage 2/);
  assert.ok(!clean.includes(fakeEmail));
  assert.ok(!clean.includes(fakeTok));
  assert.ok(!clean.includes('PRIVATE KEY'));
  assert.ok(!clean.includes('topval'));
  assert.ok(!clean.includes('internal upstream detail'));

  // 2) VPS recovery 对没认出的报错保留脱敏摘要，已知分类仍返回固定标签
  const noted = [];
  const rec = recovery({ noteUnclassified: (_, m) => noted.push(m) });
  await assert.rejects(
    () => rec.runSafe({ executor: 'codex' }, async () => {
      throw Object.assign(Error('Codex 出错（退出码 1）：' + rawErr), { executorError: true });
    }),
    e => {
      assert.match(e.message, /RuntimeError: sandbox worker crashed on stage 2/);
      assert.ok(!e.message.includes(fakeEmail));
      assert.ok(!e.message.includes(fakeTok));
      assert.ok(e.message.length <= 200);
      return true;
    },
  );
  assert.equal(noted.length, 1);
  assert.match(noted[0], /RuntimeError/);

  // 3) 节点端：开启 errorSummary 时只上传归类与脱敏摘要；未开启（旧控制面）时不发 failure.summary
  const env = makeRepo(t);
  const project = { id: 'demo', label: 'Demo', path: env.repo, verify: [], copyIgnored: [], copyUntracked: true, executors: ['codex'] };
  const config = {
    name: 'worker-err', enabled: true, isolation: 'off', concurrency: 1,
    executors: Object.fromEntries(settings.ids.map(id => [id, { bin: process.execPath }])),
    projects: [project],
  };
  const spec = {
    v: 1, id: 'err-1', attempt: 1, project: 'demo', subdir: '', mode: 'read',
    executor: 'codex', model: '', effort: '', account: '', prompt: 'run',
    verify: '', retries: 0,
    budget: { hardMs: 60000, warnMs: 30000 },
    switching: { account: false, model: false, sensitive: false, level: 'mid' },
    timeouts: { runMs: 10000, verifyMs: 10000, idleMs: 10000 }, title: '报错归类单',
  };
  const rOldCtrl = await runJob({
    dir: env.nodeDir, spec, project, config, errorSummary: false,
    execute: async () => { throw Error(rawErr); },
  });
  assert.equal(rOldCtrl.status, 'failed');
  assert.equal(rOldCtrl.failure?.kind, 'executor');
  assert.equal(rOldCtrl.failure?.summary, undefined);

  const rNewCtrl = await runJob({
    dir: env.nodeDir, spec: { ...spec, id: 'err-2' }, project, config, errorSummary: true,
    execute: async () => { throw Error(rawErr); },
  });
  assert.equal(rNewCtrl.status, 'failed');
  assert.equal(rNewCtrl.failure?.kind, 'executor');
  assert.match(rNewCtrl.failure?.summary || '', /RuntimeError: sandbox worker crashed on stage 2/);
  assert.ok(!JSON.stringify(rNewCtrl).includes(fakeEmail));
  assert.ok(!JSON.stringify(rNewCtrl).includes(fakeTok));
  assert.ok(!JSON.stringify(rNewCtrl).includes('topval'));

  // 4) 控制面接收 4 次节点单未识别报错 → 进日志、进周报 unclassified、超过 3 次触发 classify 心跳提醒
  const f = makeFlow({ HOME: env.home, CONF_DIR: env.conf }, { offlineExecutors: true });
  t.after(() => f._t.saveNow());
  await f.nodes.register({ action: 'add', name: 'worker-err' });
  const welcome = await f.nodes.handle('worker-err', '/node/hello', {
    v: 1, node: 'worker-err', version: process.version, platform: 'linux', sandboxed: 'bwrap',
    concurrency: 2, requiresApproval: false, protection: true, errorSummary: true,
    executors: [{ id: 'codex', models: ['gpt-5-codex'], modelCaps: { 'gpt-5-codex': { tier: 'mid' } } }],
    projects: [{ id: 'demo', label: 'Demo', path: env.repo }],
  });
  assert.equal(welcome.errorSummary, true);

  for (let i = 1; i <= 4; i++) {
    const [code, created] = await f.handle('/flow/jobs', 'POST', new URLSearchParams(), () => ({
      node: 'worker-err', project: 'demo', executor: 'codex', mode: 'read', prompt: 'fail ' + i, title: '错单' + i,
    }), 'console');
    assert.equal(code, 200, created.error);
    const poll = await f.nodes.handle('worker-err', '/node/poll', { v: 1, running: [] });
    const s = poll.jobs[0];
    await f.nodes.handle('worker-err', '/node/result', {
      v: 1, id: s.id, attempt: s.attempt, status: 'failed', error: '执行者失败',
      failure: { kind: 'executor', summary: 'RuntimeError: stage ' + i + ' crashed' },
      runUsage: { ms: 100, tokens: 0, warned: false },
      rounds: 1, answer: '', files: [], verifies: [],
    });
    const full = f._t.jobs().find(x => x.id === s.id);
    assert.match(full.log, /没认出的报错.*RuntimeError: stage/);
  }
  const [, usageSummary] = await f.handle('/flow/usage', 'GET', new URLSearchParams('weeks=1'), () => ({}), 'console');
  assert.equal(usageSummary.weeks[0].ex.unk.n, 4);
  assert.match(usageSummary.weeks[0].ex.unk.eg, /RuntimeError: stage 4 crashed/);
  const [, beats] = await f.handle('/flow/beats', 'GET', new URLSearchParams(), () => ({}), 'console');
  const probs = beatMod.judge(beats.state, { now: Date.now(), startedAt: Date.now() - 1000 });
  assert.ok(probs.some(p => p.id === 'classify'), '24小时超过3次应触发 classify 心跳提醒');
});

test('第5项：节点扫描并上报项目推荐验收命令，写单提示、MCP拦截报错与 /flow/verify-suggest 统一生效', async t => {
  const env = makeRepo(t);
  write(env.repo, 'package.json', JSON.stringify({ name: 'demo', scripts: { test: 'node --test', lint: 'node lint.js' } }));
  env.git('add', 'package.json');
  env.git('commit', '-qm', 'pkg');

  // 1) helloProject 直接用 flow-verify.suggest 扫出推荐命令
  const hp = settings.helloProject({ id: 'demo', label: 'Demo', path: env.repo }, () => false);
  assert.ok(Array.isArray(hp.verifySuggest) && hp.verifySuggest.length >= 1);
  assert.equal(hp.verifySuggest[0].cmd, 'npm test');

  // 2) 控制面接收后，手动写单提示、MCP 自动写单拦截报错、/flow/verify-suggest 都带推荐命令
  const f = makeFlow({ HOME: env.home, CONF_DIR: env.conf }, { offlineExecutors: true });
  t.after(() => f._t.saveNow());
  await f.nodes.register({ action: 'add', name: 'worker-v' });
  await f.nodes.handle('worker-v', '/node/hello', {
    v: 1, node: 'worker-v', version: process.version, platform: 'linux', sandboxed: 'bwrap',
    concurrency: 1, requiresApproval: false,
    executors: [{ id: 'codex', models: ['gpt-5-codex'], modelCaps: { 'gpt-5-codex': { tier: 'mid' } } }],
    projects: [hp],
  });

  // 2a) 手动（desktop/console）缺验收写单 → N1 ④：节点认出的常见测试入口自动用上（以前是只提示、标 noVerify）
  const [cMan, jMan] = await f.handle('/flow/jobs', 'POST', new URLSearchParams(), () => ({
    node: 'worker-v', project: 'demo', executor: 'codex', mode: 'write',
    prompt: '写个小工具', title: '缺验收手动单',
  }), 'console');
  assert.equal(cMan, 200, jMan.error);
  const fullMan = f._t.jobs().find(x => x.id === jMan.id);
  assert.equal(fullMan.noVerify, undefined);
  assert.equal(fullMan.verify, 'npm test');
  assert.equal(fullMan.verifySource, 'auto');
  assert.match(fullMan.log, /自动检查：改完跑 npm test/);

  // 2b) MCP（mcp）缺验收写单 → N1 ④：认出常见测试入口就直接用上，不再拦回去让主控补
  const [cMcp, jMcp] = await f.handle('/flow/jobs', 'POST', new URLSearchParams(), () => ({
    node: 'worker-v', project: 'demo', executor: 'codex', mode: 'write', from: 'claude',
    prompt: '写个小工具', title: '缺验收自动单',
  }), 'mcp');
  assert.equal(cMcp, 200, jMcp.error);
  const fullMcp = f._t.jobs().find(x => x.id === jMcp.id);
  assert.equal(fullMcp.verify, 'npm test');
  assert.equal(fullMcp.verifySource, 'auto');

  // 2c) GET /flow/verify-suggest?dir=node:worker-v/demo 返回推荐列表
  const [cSug, sug] = await f.handle('/flow/verify-suggest', 'GET', new URLSearchParams('dir=node:worker-v/demo'), () => ({}), 'console');
  assert.equal(cSug, 200, sug.error);
  assert.equal(sug.dir, 'node:worker-v/demo');
  assert.ok(sug.list.some(x => x.cmd === 'npm test'));
});

test('第7项：OpenCode 免费模型每日体检扩到节点，结果和冷却表按节点分开存且与 VPS 互不污染', async t => {
  const freeHealth = require('../free-health.js');
  assert.equal(typeof freeHealth.runFreeHealth, 'function');
  assert.equal(typeof freeHealth.shouldRun, 'function');
  assert.equal(typeof freeHealth.updateNodeCooldowns, 'function');
  assert.equal(typeof freeHealth.filterAvailableModels, 'function');

  const env = makeRepo(t);
  // 北京时间 2026-12-06 04:15:00 = UTC 2026-12-05 20:15:00
  const bjt4 = Date.UTC(2026, 11, 5, 20, 15, 0);
  const bjt10 = Date.UTC(2026, 11, 6, 2, 15, 0);
  assert.equal(freeHealth.shouldRun({}, bjt4, false), true);
  assert.equal(freeHealth.shouldRun({}, bjt10, false), false);
  assert.equal(freeHealth.shouldRun({ at: bjt4 - 3600e3 }, bjt4, false), false);

  // 1) 控制面 + 两个节点 A 和 B（各有相同免费模型列表）
  const f = makeFlow({ HOME: env.home, CONF_DIR: env.conf }, { offlineExecutors: true });
  t.after(() => f._t.saveNow());
  const regA = await f.nodes.register({ action: 'add', name: 'node-a' });
  await f.nodes.register({ action: 'add', name: 'node-b' });
  const freeModels = ['opencode/deepseek-free', 'opencode/qwen-free'];
  const freeCaps = {
    'opencode/deepseek-free': { tier: 'light', free: true },
    'opencode/qwen-free': { tier: 'light', free: true },
  };
  const baseHello = {
    v: 1, version: process.version, platform: 'linux', sandboxed: 'bwrap',
    concurrency: 1, requiresApproval: false, protection: true,
    executors: [{ id: 'opencode', models: freeModels, modelCaps: freeCaps }],
    projects: [{ id: 'demo', label: 'Demo', path: env.repo }],
  };
  const welcomeA = await f.nodes.handle('node-a', '/node/hello', { ...baseHello, node: 'node-a' });
  assert.equal(welcomeA.freeHealth, true);
  await f.nodes.handle('node-b', '/node/hello', { ...baseHello, node: 'node-b' });

  // 2) 节点 A 端在 4 点时段运行体检：deepseek-free 挂了（带敏感样本验证脱敏），qwen-free 通过
  const nodeADir = path.join(env.root, 'node-a-dir');
  fs.mkdirSync(nodeADir, { recursive: true });
  settings.save(nodeADir, {
    name: 'node-a', enabled: true, isolation: 'off', concurrency: 1,
    executors: Object.fromEntries(settings.ids.map(id => [id, { bin: id === 'opencode' ? process.execPath : '' }])),
    projects: [{ id: 'demo', label: 'Demo', path: env.repo, verify: [], copyIgnored: [], executors: ['opencode'] }],
  });
  const fakeKey = 'sk' + '-' + 'z'.repeat(22);
  let reportedPoll = null;
  const a = agent({
    dir: nodeADir, token: regA.token, hostPlatform: 'linux', now: () => bjt4,
    gatewayService: { ensure() {}, status: () => ({ state: 'unconfigured' }), routes: () => null, stop() {}, dir: nodeADir },
    inspect: async () => ({
      opencode: { installed: true, loggedIn: true, models: freeModels, modelCaps: freeCaps },
    }),
    freeProbe: async (modelId, tok) => {
      if (modelId === 'opencode/qwen-free') return { out: tok, err: '' };
      return { out: '', err: 'provider error Bearer ' + fakeKey + ' model broken' };
    },
    post: async (route, body) => {
      if (route === 'hello') return await f.nodes.handle('node-a', '/node/hello', body);
      if (route === 'poll') {
        reportedPoll = body;
        return await f.nodes.handle('node-a', '/node/poll', body);
      }
      return { ok: true };
    },
  });
  await a.step();
  a.stop();

  // 节点 A 本机落盘 free-health.json 与 node-cooldown.json，且不含假 key
  const localReport = JSON.parse(fs.readFileSync(path.join(nodeADir, 'free-health.json'), 'utf8'));
  assert.equal(localReport.results.length, 2);
  assert.ok(!JSON.stringify(localReport).includes(fakeKey));
  const localCool = JSON.parse(fs.readFileSync(path.join(nodeADir, 'node-cooldown.json'), 'utf8'));
  assert.ok(localCool['model:opencode/deepseek-free']?.until > bjt4);
  assert.equal(localCool['model:opencode/qwen-free'], undefined);

  // 节点 A 通过 poll 上报控制面，控制面分节点落盘 free-health-nodes.json 与 node-cooldowns.json
  assert.ok(reportedPoll?.freeHealth);
  assert.ok(!JSON.stringify(reportedPoll.freeHealth).includes(fakeKey));
  const nodeReports = JSON.parse(fs.readFileSync(path.join(env.conf, 'flow', 'free-health-nodes.json'), 'utf8'));
  assert.equal(nodeReports['node-a'].results.length, 2);
  assert.equal(nodeReports['node-b'], undefined);

  // 3) 节点 A 选模跳过坏掉的 deepseek-free，改选 qwen-free；节点 B 不受影响，仍按排序首选 deepseek-free
  const [, jobA] = await f.handle('/flow/jobs', 'POST', new URLSearchParams(), () => ({
    node: 'node-a', project: 'demo', executor: 'opencode', mode: 'read', prompt: '读代码', title: 'A单',
  }), 'console');
  const [, jobB] = await f.handle('/flow/jobs', 'POST', new URLSearchParams(), () => ({
    node: 'node-b', project: 'demo', executor: 'opencode', mode: 'read', prompt: '读代码', title: 'B单',
  }), 'console');
  assert.equal(jobA.model, 'opencode/qwen-free');
  assert.equal(jobB.model, 'opencode/deepseek-free');

  // GET /flow/free-health 返回含按节点分开的结果，且不污染 VPS 冷却表
  const [cfh, fhRes] = await f.handle('/flow/free-health', 'GET', new URLSearchParams(), () => ({}), 'console');
  assert.equal(cfh, 200);
  assert.equal(fhRes.nodes['node-a'].results.length, 2);
  const [, st] = await f.handle('/flow/status', 'GET', new URLSearchParams(), () => ({}), 'console');
  assert.ok(!st.cooling.some(c => c.key === 'model:opencode/deepseek-free'));
});

test('边界1：按成绩换模型、节点中途换同档模型复用 modelCaps 与学习档位在节点单上生效', async t => {
  const { nodeRecovery } = require('../node-protection.js');
  const env = makeRepo(t);
  const f = makeFlow({ HOME: env.home, CONF_DIR: env.conf }, { offlineExecutors: true });
  t.after(() => f._t.saveNow());
  await f.nodes.register({ action: 'add', name: 'w-stat' });
  await f.nodes.handle('w-stat', '/node/hello', {
    v: 1, node: 'w-stat', version: process.version, platform: 'linux', sandboxed: 'bwrap',
    concurrency: 1, requiresApproval: false, protection: true,
    executors: [{
      id: 'codex',
      models: ['gpt-5-mid-a', 'gpt-5-mid-b'],
      modelCaps: {
        'gpt-5-mid-a': { tier: 'mid', efforts: ['low', 'medium', 'high'] },
        'gpt-5-mid-b': { tier: 'mid', efforts: ['low', 'medium', 'high'] },
      },
    }],
    projects: [{ id: 'demo', label: 'Demo', path: env.repo }],
  });

  // 写入近 30 天 gpt-5-mid-a 在 mid 档 6 单 5 单失败的成绩 → 按成绩自动改选 gpt-5-mid-b
  const usageFile = path.join(env.conf, 'flow', 'usage.jsonl');
  const rows = [];
  for (let i = 0; i < 6; i++) {
    rows.push(JSON.stringify({ t: Date.now() - 3600e3, kind: 'job', id: 'bad-' + i, executor: 'codex', model: 'gpt-5-mid-a', level: 'mid', status: i < 5 ? 'failed' : 'done' }));
  }
  fs.mkdirSync(path.dirname(usageFile), { recursive: true });
  fs.writeFileSync(usageFile, rows.join('\n') + '\n');
  const [c1, j1] = await f.handle('/flow/jobs', 'POST', new URLSearchParams(), () => ({
    node: 'w-stat', project: 'demo', executor: 'codex', mode: 'read', level: 'mid',
    prompt: '分析代码', title: '按成绩选模单',
  }), 'console');
  assert.equal(c1, 200, j1.error);
  assert.equal(j1.model, 'gpt-5-mid-b');
  assert.match(j1.pick.why, /改用 gpt-5-mid-b/);

  // 节点端 nodeRecovery 收到模型下线报错时，利用 modelCaps 换同档备用模型并保留匹配强度
  const st = { executor: 'codex' };
  const rec = nodeRecovery({
    spec: {
      executor: 'codex', model: 'gpt-5-mid-a', effort: 'high', account: '', mode: 'read',
      switching: { account: false, model: true, sensitive: false, level: 'mid' },
    },
    dir: env.nodeDir, cwd: env.repo, state: st,
    models: ['gpt-5-mid-a', 'gpt-5-mid-b', 'gpt-5-light'],
    modelCaps: {
      'gpt-5-mid-a': { tier: 'mid', efforts: ['medium', 'high'] },
      'gpt-5-mid-b': { tier: 'mid', efforts: ['low', 'medium'] },
      'gpt-5-light': { tier: 'light', efforts: ['low'] },
    },
    slots: () => ['default'], emit: () => {}, now: () => 1000,
  });
  let calls = 0;
  await rec.runSafe(st, async () => {
    calls++;
    if (calls === 1) throw Error('model gpt-5-mid-a not found');
  });
  assert.equal(calls, 2);
  assert.equal(st.model, 'gpt-5-mid-b');
  assert.equal(st.effort, 'medium');
});

test('边界2：新旧控制面/节点兼容（旧控制面不收 freeHealth/summary）与体检全挂不冷却、临时题目目录收尾清理', async t => {
  const freeHealth = require('../free-health.js');
  const { probeFreeModel } = require('../../local/node-executor.js');
  const env = makeRepo(t);
  const bjt4 = Date.UTC(2026, 11, 5, 20, 15, 0);

  // 1) probeFreeModel 在独立临时目录写 probe.txt，结束后自动清理该目录
  let probeCwd = '', probeText = '';
  const pr = await probeFreeModel(process.execPath, env.nodeDir, 'opencode/qwen-free', 'pong-abc', {
    launch: async (_bin, args, opts) => {
      probeCwd = opts.cwd;
      probeText = fs.readFileSync(path.join(opts.cwd, 'probe.txt'), 'utf8').trim();
      assert.ok(args.includes('-m') && args.includes('opencode/qwen-free'));
      return { code: 0, stdout: Buffer.from(probeText), stderr: Buffer.from('') };
    },
  });
  assert.equal(pr.out, 'pong-abc');
  assert.equal(probeText, 'pong-abc');
  assert.equal(fs.existsSync(probeCwd), false);

  // 2) 全部免费模型都失败 → 视为体检或网络问题，不写入冷却表
  const allBad = await freeHealth.runFreeHealth({
    list: ['opencode/a-free', 'opencode/b-free'],
    probe: async () => ({ out: '', err: 'network down' }),
    now: () => bjt4, force: true,
  });
  assert.equal(allBad.anyOk, false);
  assert.deepEqual(allBad.cooled, []);
  const coolFile = path.join(env.nodeDir, 'node-cooldown.json');
  freeHealth.applyLocalCooldown(coolFile, { at: allBad.at, results: allBad.results }, bjt4);
  assert.equal(fs.existsSync(coolFile), false);

  // 3) 新节点连旧控制面（hello 回复不带 freeHealth / errorSummary）→ poll 不带 freeHealth 字段
  const oldNodeDir = path.join(env.root, 'old-ctrl-node');
  fs.mkdirSync(oldNodeDir, { recursive: true });
  settings.save(oldNodeDir, {
    name: 'n-old-ctrl', enabled: true, isolation: 'off', concurrency: 1,
    executors: Object.fromEntries(settings.ids.map(id => [id, { bin: id === 'opencode' ? process.execPath : '' }])),
    projects: [{ id: 'demo', label: 'Demo', path: env.repo, verify: [], copyIgnored: [], executors: ['opencode'] }],
  });
  let seenPoll = null;
  const a = agent({
    dir: oldNodeDir, token: 'a'.repeat(64), hostPlatform: 'linux', now: () => bjt4,
    gatewayService: { ensure() {}, status: () => ({ state: 'unconfigured' }), routes: () => null, stop() {}, dir: oldNodeDir },
    inspect: async () => ({
      opencode: { installed: true, loggedIn: true, models: ['opencode/qwen-free'], modelCaps: { 'opencode/qwen-free': { tier: 'light', free: true } } },
    }),
    freeProbe: async (_id, tok) => ({ out: tok, err: '' }),
    post: async (route, body) => {
      // 模拟旧控制面：hello 不返回 errorSummary 和 freeHealth
      if (route === 'hello') return { v: 1, leaseMs: 90000, pollMs: 25000 };
      if (route === 'poll') { seenPoll = body; return { v: 1, jobs: [], cancel: [], apply: [] }; }
      return { ok: true };
    },
  });
  await a.step();
  a.stop();
  assert.equal(seenPoll.freeHealth, undefined);
});








test('依赖目录按需带入：默认 auto 只在写任务且项目声明了依赖时带，只读单和没声明的不带；有就带 / 不带两档照旧', async t => {
  const sandbox = require('../sandbox.js');
  const { runJob } = require('../../local/node-work.js');
  const env = makeRepo(t);
  write(env.repo, '.gitignore', 'node_modules/\ntarget/\n.venv/\n');
  env.git('add', '.gitignore');
  env.git('commit', '-qm', 'ignore deps');
  write(env.repo, 'node_modules/pkg/index.js', 'dep');
  write(env.repo, 'target/out.bin', 'bin');
  write(env.repo, '.venv/lib.py', 'x');

  // 规则本身
  assert.deepEqual(sandbox.wantedDeps('auto', 'write', env.repo), []);
  assert.deepEqual(sandbox.wantedDeps(undefined, 'write', env.repo), []);
  assert.deepEqual(sandbox.wantedDeps(true, 'write', env.repo), sandbox.DEP_DIRS);
  assert.deepEqual(sandbox.wantedDeps(false, 'write', env.repo), []);
  write(env.repo, 'package.json', '{"name":"x","scripts":{"test":"node t.js"}}');
  assert.deepEqual(sandbox.wantedDeps('auto', 'write', env.repo), [], '只有 scripts 没有依赖不带');
  write(env.repo, 'package.json', '{"devDependencies":{"pkg":"1.0.0"}}');
  write(env.repo, 'requirements-dev.txt', 'pytest\n');
  assert.deepEqual(sandbox.wantedDeps('auto', 'write', env.repo), ['node_modules', '.venv', 'venv']);
  assert.deepEqual(sandbox.wantedDeps('auto', 'read', env.repo), [], '只读单不带');
  assert.equal(sandbox.depsSetting(undefined), 'auto');
  assert.equal(sandbox.depsSetting(true), true);
  assert.equal(sandbox.depsSetting('always'), 'auto');
  env.git('add', 'package.json', 'requirements-dev.txt');
  env.git('commit', '-qm', 'manifests');

  // 节点上跑：auto 带 node_modules、.venv，不带 target；日志说明带了什么
  const config = {
    name: 'worker-a', enabled: true, isolation: 'off', concurrency: 1,
    executors: Object.fromEntries(settings.ids.map(id => [id, { bin: process.execPath }])), projects: [],
  };
  const spec = {
    v: 1, id: 'auto-1', attempt: 1, project: 'demo', subdir: '', mode: 'write',
    executor: 'codex', model: '', effort: '', account: '', prompt: 'x',
    verify: '', retries: 0, timeouts: { runMs: 10000, verifyMs: 10000 }, title: '按需依赖',
  };
  const project = { id: 'demo', label: 'Demo', path: env.repo, verify: [], copyIgnored: [], copyUntracked: true, executors: ['codex'] };
  const logs = [];
  let seen = null;
  const r = await runJob({
    dir: env.nodeDir, spec, project, config: { ...config, projects: [project] }, log: m => logs.push(m),
    execute: async ({ cwd, state }) => {
      seen = ['node_modules/pkg/index.js', '.venv/lib.py', 'target/out.bin'].map(f => fs.existsSync(path.join(cwd, f)));
      write(cwd, 'app.js', 'module.exports = 3;\n');
      state.answer = 'ok';
    },
  });
  assert.equal(r.status, 'ok', r.error);
  assert.deepEqual(seen, [true, true, false]);
  assert.ok(logs.some(m => m.includes('带上依赖目录：node_modules、.venv')), logs.join('\n'));
  assert.deepEqual(r.files.map(f => f.path), ['app.js']);

  // 设成「不带」：一个都不带，也不当新文件复制
  const off = { ...project, copyDeps: false };
  const r2 = await runJob({
    dir: env.nodeDir, spec: { ...spec, id: 'auto-2' }, project: off, config: { ...config, projects: [off] },
    execute: async ({ cwd, state }) => {
      seen = ['node_modules', '.venv', 'target'].map(f => fs.existsSync(path.join(cwd, f)));
      state.answer = 'ok';
    },
  });
  assert.equal(r2.status, 'ok', r2.error);
  assert.deepEqual(seen, [false, false, false]);
});
