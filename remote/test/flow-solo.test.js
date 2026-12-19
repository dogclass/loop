'use strict';
// F3 Q 单（第三版）：独立副本单跳路线完整测试
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { PassThrough } = require('node:stream');
const { createHash } = require('node:crypto');
const { createRequire } = require('node:module');
const { execFileSync } = require('node:child_process');
const vm = require('node:vm');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const flow = require('../flow.js');
const makeCodeSession = require('../code-session.js');
const codeView = require('../code-view.js');
const codeFork = require('../code-fork.js');
const platform = require('../platform/index.js');
const flowSolo = require('../flow-solo.js');
const { gitRepo } = require('./helpers/git-fixture.js');

// 权限桥优先用真实回环。沙箱拒绝监听时，复用同一套 HTTP 解析器和内存连接。
test.before(require('./fixtures/loopback.js').loopback);

const sha256 = (data) => createHash('sha256').update(data).digest('hex');

function temp(t, prefix = 'flow-solo-') {
  // 一律放系统临时目录；Windows 上 os.tmpdir() 可能是 8.3 短名，用 realpathSync.native 展开成真实长路径
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(async () => {
    try { await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch (e) {
      if (process.platform !== 'win32' || !['EBUSY', 'EPERM', 'ENOTEMPTY'].includes(e.code)) throw e;
      // Windows：目录被短暂占用（本测试进程之外没有残留子进程，见下方诊断）。挪到进程退出时再删，删不掉会打印出来
      const out = execFileSync('powershell', ['-NoProfile', '-Command', `Get-CimInstance Win32_Process | Where-Object { $_.ParentProcessId -eq ${process.pid} -or $_.CommandLine -match 'solo-' } | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $($_.Name) $($_.CommandLine)" }`], { encoding: 'utf8' });
      console.error('DIAG-EBUSY', e.code, e.path, 'mypid', process.pid, 'children:', out.trim() || '(无)');
      deferredRm.push(root);
    }
  });
  return root;
}
// 收尾时被短暂占用、没删掉的临时目录：进程退出时再删一次，仍删不掉就打印路径（不静默留垃圾）
const deferredRm = [];
process.once('exit', () => {
  for (const dir of deferredRm) {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); console.error('DEFERRED-RM ok', dir); } catch (e) { console.error('DEFERRED-RM failed', dir, e.code); }
  }
});

async function waitUntil(pred, ms = 10000) {
  const end = Date.now() + ms;
  while (!(await pred()) && Date.now() < end) await delay(20);
  return await pred();
}

// 统一用「Node 可执行程序 + 脚本参数」作为测试假执行者，不生成 .cmd，Windows / Linux 均可直接进入目标场景
function makeFakeClaudeCli(root, name, scriptLines) {
  const binScript = path.join(root, `${name}.js`);
  // 帮助和版本输出后立刻退出，像其他执行者夹具一样把整行同步写给父进程。
  const output = "const console = { log: line => require('node:fs').writeSync(1, line + '\\n') };";
  const prelude = 'if (process.argv.slice(2).includes("--version")) { console.log("1.0.0"); process.exit(0); }';
  fs.writeFileSync(binScript, [output, prelude, ...scriptLines].join('\n'));
  return { cmd: process.execPath, args: [binScript] };
}

function nodeVerifyCmd(jsCode) {
  const b64 = Buffer.from(jsCode, 'utf8').toString('base64');
  const inline = `"${process.execPath}" -e "eval(Buffer.from('${b64}','base64').toString('utf8'))"`;
  if (inline.length <= 480) return inline;
  // 临时目录路径变长后命令可能超过节点协议的 500 字上限：改成写脚本文件再跑
  if (!verifyScriptDir) {
    verifyScriptDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'fsv-')));
    process.once('exit', () => { try { fs.rmSync(verifyScriptDir, { recursive: true, force: true }); } catch { /* 进程退出时尽力清 */ } });
  }
  const file = path.join(verifyScriptDir, `v${++verifyScriptSeq}.js`);
  fs.writeFileSync(file, jsCode);
  return `"${process.execPath}" "${file}"`;
}
let verifyScriptDir = '';
let verifyScriptSeq = 0;

// 用 vm 加载 flow-mcp.js（不启服务、不读宿主机凭据），可注入假时钟与自定义环境变量
function loadBridge(conf, handle, { chat = 'chat1', phone = false, env = {}, clock = null } = {}) {
  const file = require.resolve('../flow-mcp.js');
  const local = createRequire(file);
  const mod = { exports: {} };
  const stdin = new PassThrough();
  const replies = new EventEmitter();
  const requests = [];
  const proc = {
    argv: phone ? ['node', file, '--feishu'] : ['node', file],
    stdin,
    stdout: { write: (msg) => replies.emit('reply', JSON.parse(msg)) },
    env: {
      VPSC_CONF_DIR: conf,
      ...(chat ? { VPSC_FLOW_CHAT: chat } : {}),
      ...env,
    },
  };
  const http = {
    request(opts, cb) {
      const request = new EventEmitter();
      const u = new URL(opts.path, 'http://localhost');
      let body;
      request.write = (data) => { body = JSON.parse(data); };
      request.end = async () => {
        try {
          requests.push({ method: opts.method, url: u, body });
          const [statusCode, value] = await handle(u.pathname, opts.method, u.searchParams, () => body, 'mcp');
          const response = Object.assign(new PassThrough(), { statusCode });
          cb(response);
          response.end(Buffer.from(JSON.stringify(value)));
        } catch (e) { request.emit('error', e); }
      };
      return request;
    },
  };
  const load = (name) => {
    if (name === 'http') return http;
    if (name === 'fs') return { readFileSync: () => 'test-bridge' };
    if (name === './platform/index.js') return { ...platform, privateRead: () => 'test-bridge' };
    return local(name);
  };
  load.main = mod;
  const FakeDate = clock ? class extends Date {
    static now() { return clock.now(); }
  } : Date;
  const fakeSetTimeout = (fn, ms) => {
    if (clock && typeof ms === 'number' && ms > 0) clock.advance(ms);
    queueMicrotask(fn);
  };
  vm.compileFunction(
    fs.readFileSync(file, 'utf8'),
    ['require', 'module', 'process', 'setTimeout', 'Date'],
    { filename: file },
  )(load, mod, proc, fakeSetTimeout, FakeDate);
  let i = 0;
  const rpc = async (method, params = {}) => {
    const reply = once(replies, 'reply');
    stdin.write(Buffer.from(JSON.stringify({ id: ++i, method, params }) + '\n'));
    return (await reply)[0].result;
  };
  return {
    rpc,
    requests,
    tools: mod.exports.TOOLS,
    instructions: mod.exports.instructions,
    call: (name, args = {}) => mod.exports.call(++i, name, args),
  };
}

// ---------------------------------------------------------------- 1. 工具表与说明文字（含基线哈希）
test('工具表与说明文字：solo 在最末尾且带副本说明；定时 Code 不开放；根因查询仅桌面可用；手机桥逐字节不变且硬调被拒', async (t) => {
  const dir = temp(t);
  const vps = loadBridge(dir, () => [200, {}], { chat: 'c1', env: { VPSC_LOCAL_CONTROL: '' } });
  const loop = loadBridge(dir, () => [200, {}], { chat: 'c1', env: { VPSC_LOCAL_CONTROL: '1' } });
  const phoneVps = loadBridge(dir, () => [200, {}], { chat: 'c1', phone: true, env: { VPSC_LOCAL_CONTROL: '' } });
  const phoneLoop = loadBridge(dir, () => [200, {}], { chat: 'c1', phone: true, env: { VPSC_LOCAL_CONTROL: '1' } });

  assert.equal(vps.tools.length, 39);
  assert.equal(vps.tools.at(-3).name, 'rootcause');
  assert.equal(vps.tools.at(-1).name, 'job_file');
  assert.equal(vps.tools.some((x) => x.name === 'solo'), false);
  assert.doesNotMatch(vps.instructions, /单跳/);
  const vpsP1 = await vps.rpc('tools/list');
  const vpsP2 = await vps.rpc('tools/list', { cursor: vpsP1.nextCursor });
  assert.equal(vpsP1.tools.some((x) => x.name === 'solo'), false);
  assert.equal(vpsP2.tools.at(-1).name, 'job_file');
  await assert.rejects(vps.call('solo', { action: 'open' }), /没有这个工具/);
  assert.equal(vps.requests.length, 0);

  assert.equal(loop.tools.length, 40);
  assert.equal(loop.tools.at(-4).name, 'rootcause');
  assert.equal(loop.tools.at(-2).name, 'job_file');
  assert.equal(loop.tools.at(-1).name, 'solo');
  const schedLoop = loop.tools.find((x) => x.name === 'schedule');
  const schedVps = vps.tools.find((x) => x.name === 'schedule');
  assert.equal(schedLoop.inputSchema.properties.kind, undefined);
  assert.equal(schedLoop.inputSchema.properties.perm_mode, undefined);
  assert.equal(schedVps.inputSchema.properties.kind, undefined);
  await assert.rejects(loop.call('schedule', { action: 'add', kind: 'code', perm_mode: 'auto' }), /控制台设置定时 Code/);
  assert.equal(loop.requests.length, 0);
  const soloTool = loop.tools.at(-1);
  assert.equal(soloTool.inputSchema.properties.node, undefined, 'solo 工具参数应去掉 node');
  assert.ok(soloTool.inputSchema.properties.title);
  assert.ok(soloTool.inputSchema.properties.project);
  assert.ok(soloTool.inputSchema.properties.subdir);
  assert.deepEqual(soloTool.inputSchema.properties.action.enum, ['open', 'wait']);
  assert.deepEqual(soloTool.inputSchema.properties.executor.enum, ['claude', 'codex', 'agy']);
  assert.deepEqual(soloTool.inputSchema.properties.perm_mode.enum, ['auto', 'auto-edit', 'ask', 'plan']);
  assert.equal(soloTool.inputSchema.properties.seconds.minimum, 0);
  assert.equal(soloTool.inputSchema.properties.seconds.maximum, 1500);
  assert.match(soloTool.description, /在独立副本里做，副本里没有被 \.gitignore 忽略的文件（比如 node_modules），要先装依赖才能跑的项目别用/);
  assert.match(soloTool.description, /跨目录.*并行.*另一个模型把关.*20 个文件.*400 行.*git/);

  const loopP1 = await loop.rpc('tools/list');
  const loopP2 = await loop.rpc('tools/list', { cursor: loopP1.nextCursor });
  assert.equal(loopP1.tools.some((x) => x.name === 'solo'), false);
  assert.equal(loopP2.tools.at(-2).name, 'job_file');
  assert.equal(loopP2.tools.at(-1).name, 'solo');
  assert.match(loop.instructions, /单跳/);
  assert.match(loop.instructions, /改派成正常任务单.*wait/);

  for (const [label, ph, baseInstr] of [
    ['phone-vps', phoneVps, vps.instructions],
    ['phone-loop', phoneLoop, loop.instructions.slice(0, -flowSolo.SOLO_INSTRUCTIONS.length)],
  ]) {
    const list = (await ph.rpc('tools/list')).tools;
    assert.equal(list.some((x) => x.name === 'solo'), false, label);
    assert.equal(ph.tools.some((x) => x.name === 'solo'), false, label);
    assert.equal(ph.instructions, baseInstr, label + ' 说明文字应逐字节不变');
    await assert.rejects(ph.call('solo', { action: 'open' }), (e) => e.message === '请到电脑控制台操作');
    assert.equal(ph.requests.length, 0, label);
  }

  // 基线 6bca18b。A1-8 只从回环的 schedule 参数表删除 kind 和 perm_mode，影响全表和第一页。
  const BASELINE_HASHES = {
    vpsPrev37: 'a3ff2980f20125eaf6ec867469dea842fc91af4821f2f1c94db158b7d8634159',
    vpsTools38: 'ac099a8db8aee200dc71cfcc8bca3f623be16fbaefc413dfa0681cd03b041e99',
    vpsPage1: 'de394413125a69f770d9a717bd40d7a4b40dac16c38451906ee210d74d9735e7',
    vpsPage2: '93fdca8efc725cc3b1ee03bc3e67ac279c1ec64f395de64ae31d731e739f363a',
    vpsInstr: 'd63721037d7d964d11b5ce2c954dbae46024e4ea0278bb05073cfabc7bc4a884',
    loopTools38: '8e11324cdbf8da282c751532b16a047bfb4b0f3752c154ac1deb52d729a590bb',
    loopPage1: '35e7e72c93a8d1d4194d7ff105ef2db83e5032359f0e03077730f84dc546dcd1',
    loopPage2Base: '8c226bf6dcc7c7a3aac1bb01c59155bcaae2fae14efcb59458cb1f2ab2838b01',
    loopInstrBase: 'c0ac9dda4b12403bb29c40ae69a6c32e472185c69e59728433de41e3944f06c9',
    phoneVpsExposed: '8a85977e61dc2a20f9ac5e0f443f279e41640185948b6d1b0c5cc42c612671cc',
    phoneLoopExposed: '9ed5ede8f36b93f7a4f6fd8a5a125e702f9f9f3cacb9ad43401873580659b2da',
  };
  // 桌面主控第二页多了只读根因查询。逐项检查新增位置，手机桥对外工具仍按旧基线核对。
  const beforeCauses = tools => {
    const original = tools.filter(t => t.name !== 'rootcause');
    assert.equal(tools.length - original.length, 1);
    return original;
  };
  assert.deepEqual(vpsP2.tools.at(-3), vps.tools.at(-3));
  assert.deepEqual(loopP2.tools.at(-4), loop.tools.at(-4));
  assert.equal(sha256(JSON.stringify(beforeCauses(vps.tools.slice(0, -1)))), BASELINE_HASHES.vpsPrev37);
  assert.equal(sha256(JSON.stringify(beforeCauses(vps.tools))), BASELINE_HASHES.vpsTools38);
  assert.equal(sha256(JSON.stringify(vpsP1.tools)), BASELINE_HASHES.vpsPage1);
  assert.equal(sha256(JSON.stringify(beforeCauses(vpsP2.tools))), BASELINE_HASHES.vpsPage2);
  assert.equal(sha256(vps.instructions), BASELINE_HASHES.vpsInstr);
  const vpsInit = await vps.rpc('initialize', {});
  assert.equal(sha256(vpsInit.instructions), BASELINE_HASHES.vpsInstr);

  assert.equal(sha256(JSON.stringify(beforeCauses(loop.tools.slice(0, -1)))), BASELINE_HASHES.loopTools38);
  assert.equal(sha256(JSON.stringify(loopP1.tools)), BASELINE_HASHES.loopPage1);
  assert.equal(sha256(JSON.stringify(beforeCauses(loopP2.tools.slice(0, -1)))), BASELINE_HASHES.loopPage2Base);
  assert.ok(loop.instructions.endsWith(flowSolo.SOLO_INSTRUCTIONS));
  assert.equal(sha256(loop.instructions.slice(0, -flowSolo.SOLO_INSTRUCTIONS.length)), BASELINE_HASHES.loopInstrBase);
  const loopInit = await loop.rpc('initialize', {});
  assert.equal(loopInit.instructions, loop.instructions);

  const phoneVpsList = (await phoneVps.rpc('tools/list')).tools;
  const phoneLoopList = (await phoneLoop.rpc('tools/list')).tools;
  assert.equal(sha256(JSON.stringify(phoneVps.tools)), BASELINE_HASHES.vpsTools38);
  assert.equal(sha256(JSON.stringify(phoneVpsList)), BASELINE_HASHES.phoneVpsExposed);
  assert.equal(sha256(phoneVps.instructions), BASELINE_HASHES.vpsInstr);
  assert.equal(sha256(JSON.stringify(phoneLoop.tools)), BASELINE_HASHES.loopTools38);
  assert.equal(sha256(JSON.stringify(phoneLoopList)), BASELINE_HASHES.phoneLoopExposed);
  assert.equal(sha256(phoneLoop.instructions), BASELINE_HASHES.loopInstrBase);
  assert.deepEqual(loop.tools.slice(0, -1).map((x) => x.name), vps.tools.map((x) => x.name));
  assert.equal(JSON.stringify(phoneLoop.tools), JSON.stringify(beforeCauses(loop.tools.slice(0, -1))));

  const walkEnum = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node.enum)) assert.equal(node.enum.includes(''), false);
    for (const v of Object.values(node)) walkEnum(v);
  };
  walkEnum(soloTool.inputSchema);
});

// ---------------------------------------------------------------- 辅助：搭建本机控制面 + 节点 + 假/真 codeSession
async function setupLoopFlow(t, { projectPath, verify = ['npm test'], online = true, verifyChecks = true, requiresApproval = true, redlines = null, soloVerifyMs, soloFsOps } = {}) {
  const root = temp(t, 'solo-flow-');
  const conf = path.join(root, 'conf');
  fs.mkdirSync(conf, { recursive: true });
  platform.privateDir(conf);
  const signer = require('../../local/window-sign.js').windowSigner(conf);
  const pubDer = signer.publicKey.export({ type: 'spki', format: 'der' });
  const pubKeyId = createHash('sha256').update(pubDer).digest('hex');
  const keyDir = path.join(conf, 'window-keys');
  fs.mkdirSync(keyDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(keyDir, pubKeyId + '.pub'), pubDer, { mode: 0o600 });
  let clockMs = Date.UTC(2026, 11, 15, 4, 0, 0); // 北京时间 12:00
  const f = flow({ HOME: root, CONF_DIR: conf, edition: 'loop', localControl: true }, {
    noTimers: true,
    offlineExecutors: true,
    now: () => clockMs,
    ...(soloVerifyMs != null && { soloVerifyMs }),
    ...(soloFsOps && { soloFsOps }),
  });
  t.after(() => f._t.saveNow());

  const regBody = { name: 'local-pc', action: 'add' };
  await f.nodes.register({ ...regBody, windowProof: signer.sign(regBody) });
  const projDir = projectPath || path.join(root, 'repo');
  if (!fs.existsSync(projDir)) fs.mkdirSync(projDir, { recursive: true });
  if (online) {
    await f.nodes.handle('local-pc', '/node/hello', {
      v: 1,
      node: 'local-pc',
      version: '1.0',
      platform: process.platform,
      concurrency: 2,
      requiresApproval,
      verifyChecks,
      executors: [{ id: 'claude' }, { id: 'codex' }, { id: 'agy' }],
      projects: [{
        id: 'demo',
        path: projDir,
        label: '演示仓库',
        ...(verify ? { verify } : {}),
        ...(redlines ? { redlines } : {}),
      }],
    });
  }
  return {
    root,
    conf,
    projDir,
    f,
    signer,
    now: () => clockMs,
    advance: (ms) => { clockMs += ms; },
  };
}

function makeFakeCode({ isGit = true, busy = false, caps = { snapshot: true, worktree: true } } = {}) {
  const sessions = new Map();
  const opens = [];
  const droppedCopies = [];
  let seq = 0;
  return {
    sessions,
    opens,
    droppedCopies,
    state: { isGit, busy, caps },
    api: {
      open: async (b) => {
        opens.push(b);
        const id = 'cs' + String(++seq).padStart(8, '0');
        const baseCommit = b.solo?.origin?.baseCommit || 'a'.repeat(40);
        const forkRoot = b.solo?.origin?.forkRoot || b.cwd;
        const s = {
          id,
          title: b.title,
          executor: b.executor,
          env: b.env || 'local',
          cwd: b.cwd,
          forkOf: { cwd: b.cwd, root: forkRoot, commit: baseCommit },
          pick: b.model || '',
          model: b.model || '',
          effort: b.effort || '',
          permMode: b.permMode || 'auto',
          isGit: true,
          baseCommit,
          running: true,
          status: 'running',
          pendingApproval: null,
          pendingQuestion: null,
          queue: [],
          lane: b.lane,
          chat: b.chat,
          solo: {
            ...b.solo,
            ...(b.solo?.origin ? { origin: { ...b.solo.origin, baseCommit, forkRoot, forkCwd: b.cwd } } : {}),
          },
          msgs: [{ n: 1, role: 'user', text: b.text, turnN: 1, ...(b.solo?.turnId && { soloTurnId: b.solo.turnId }) }],
          turns: [{
            n: 1,
            ...(b.solo?.turnId && { soloTurnId: b.solo.turnId }),
            status: 'running',
            startCommit: baseCommit,
            endCommit: null,
            changedFiles: [],
            changedSource: null,
          }],
          createdAt: b.solo?.openedAt || Date.now(),
          upd: Date.now(),
        };
        sessions.set(id, s);
        return { id, title: s.title, permMode: s.permMode };
      },
      get: async (id) => sessions.get(id) || null,
      isLive: (id, ref) => sessions.get(id) === ref,
      save: async (s) => { sessions.set(s.id, s); return s; },
      beginBring: (id, ref) => sessions.get(id) === ref,
      endBring: () => {},
      dropCopy: async (s) => { droppedCopies.push(s.id); delete s.forkOf; return { ok: true, removed: true }; },
      isGitRepo: async () => isGit,
      hasActiveInDir: async () => busy,
      capabilities: async ({ env = 'local' } = {}) => {
        if (env !== 'local') return { snapshot: false, worktree: false, reason: '节点会话暂不支持单跳' };
        return caps;
      },
      listSolo: () => [...sessions.values()].filter((s) => flowSolo.isSoloSession(s)),
    },
  };
}

// 辅助：在真实 git 仓库里为测试构造一个带独立副本的 solo 会话（未改原目录）
async function createRealSoloFixture({ conf, cs, origDir, project = 'demo', subdir = '', executor = 'codex', model = '', effort = '', verify = '', prompt = '小改动', turnStatus = 'completed', nowMs = Date.now(), turnId = 'st-' + Math.random().toString(36).slice(2), sid = 'cs-solo-' + Math.random().toString(36).slice(2, 10) }) {
  const workOrig = subdir ? path.join(origDir, subdir) : origDir;
  const gitCtx = await codeView.resolveGitRoot(workOrig);
  const base = await codeView.takeSnapshot(workOrig, sid, 'base');
  const dest = codeFork.forkDir(path.join(conf, 'flow'), sid);
  const wt = await codeFork.addWorktree({ cwd: workOrig, commit: base.commit, dest });
  const session = {
    id: sid,
    title: '单跳：测试会话',
    executor,
    env: 'local',
    cwd: wt.cwd,
    forkOf: { cwd: workOrig, root: wt.root, commit: base.commit },
    pick: model,
    model,
    effort,
    permMode: 'auto',
    isGit: true,
    baseCommit: base.commit,
    running: false,
    status: 'idle',
    lane: 'solo',
    chat: 'chat1',
    solo: {
      state: 'running',
      stage: '',
      reason: '',
      reasonCode: '',
      failReason: '',
      failCode: '',
      verify,
      verifyResult: null,
      result: null,
      fileCount: null,
      bringFiles: null,
      job: '',
      jobCancelled: false,
      turn: 1,
      turnId,
      origin: {
        rawCwd: workOrig,
        realCwdPath: gitCtx.realRoot,
        realCwd: flowSolo.normDirKey(gitCtx.realRoot),
        gitTopPath: gitCtx.gitTop,
        gitTop: flowSolo.normDirKey(gitCtx.gitTop),
        gitCommonDir: flowSolo.normDirKey(gitCtx.gitCommonDir),
        prefix: gitCtx.prefix || '',
        baseCommit: base.commit,
        projectPath: flowSolo.normDirKey(origDir),
        forkRoot: wt.root,
        forkCwd: wt.cwd,
      },
      openedAt: nowMs - 2000,
      finishedAt: 0,
      node: 'local-pc',
      project,
      subdir,
      cwd: 'node:local-pc/' + project,
      model,
      effort,
      via: '工作流页对话',
      originTitle: '测试会话',
    },
    msgs: [
      { n: 1, role: 'user', text: prompt, turnN: 1, soloTurnId: turnId },
      { n: 2, role: 'assistant', text: '处理完了', turnN: 1, soloTurnId: turnId },
    ],
    turns: [{
      n: 1,
      soloTurnId: turnId,
      status: turnStatus,
      startCommit: base.commit,
      endCommit: base.commit,
      changedSource: 'snapshot',
      changedFiles: [],
    }],
    n: 2,
    queue: [],
    createdAt: nowMs - 2000,
    upd: nowMs,
  };
  cs._t.sessions.set(sid, session);
  await cs.soloApi.save(session, ['id', 'title', 'executor', 'env', 'cwd', 'forkOf', 'pick', 'model', 'effort', 'permMode', 'isGit', 'baseCommit', 'running', 'status', 'lane', 'chat', 'solo', 'msgs', 'turns', 'n', 'queue', 'createdAt', 'upd']);
  return { sid, turnId, base: base.commit, wt, session };
}

test('回环 MCP 不接受更新、运行控制台的定时 Code，仍能保存普通定时派单并保留主控来源', async t => {
  const { f, conf, projDir } = await setupLoopFlow(t);
  const bridge = loadBridge(conf, f.handle, { chat: 'chat1', env: { VPSC_LOCAL_CONTROL: '1', VPSC_FLOW_VIA: 'agy' } });
  f.setCodeSched({ open: () => assert.fail('不应打开 Code 会话') });
  const row = { executor: 'claude', prompt: '检查改动', cwd: projDir, every_minutes: 60 };
  const [status, saved] = await f.handle('/flow/schedules', 'POST', new URLSearchParams(),
    () => ({ ...row, action: 'save', kind: 'code' }), 'console');
  assert.equal(status, 200, saved.error);
  await assert.rejects(bridge.call('schedule', { action: 'update', id: saved.id, title: '改名' }), /控制台设置定时 Code/);
  await assert.rejects(bridge.call('schedule', { action: 'run', id: saved.id }), /不能定时开 Code/);
  assert.match(await bridge.call('schedule', { ...row, action: 'add', mode: 'write', via: '伪造' }), /已新建/);
  assert.equal(f._t.scheds()[1].via, '反重力');
});

// ---------------------------------------------------------------- 2. 开之前拒绝的五种情况
test('开之前拒绝的五种情况逐条断言，均提示改用 dispatch 且拒绝后没有留下会话', async (t) => {
  const a = await setupLoopFlow(t);
  gitRepo(a.projDir, { 'index.js': 'const x = 1;\n' }, { localAuthor: true, autocrlf: false });

  // 情况 1：桥没有对话号
  const fake1 = makeFakeCode();
  a.f.setCodeSolo(fake1.api);
  const noChatBridge = loadBridge(a.conf, a.f.handle, { chat: '', env: { VPSC_LOCAL_CONTROL: '1' } });
  await assert.rejects(
    noChatBridge.call('solo', { action: 'open', executor: 'claude', prompt: '修一下', cwd: a.projDir }),
    /没有主控对话号.*dispatch/,
  );
  const [cNoChat, bNoChat] = await a.f.handle('/flow/act', 'POST', new URLSearchParams(),
    () => ({ action: 'solo-open', args: { executor: 'claude', prompt: '修一下', cwd: a.projDir, chat: 'spoof' } }), 'mcp');
  assert.equal(cNoChat, 400);
  assert.match(bNoChat.error, /对话号.*dispatch/);
  assert.equal(fake1.sessions.size, 0);

  // 情况 2：目录不是 git 仓库
  const fakeNonGit = makeFakeCode({ isGit: false });
  a.f.setCodeSolo(fakeNonGit.api);
  const mcp = loadBridge(a.conf, a.f.handle, { chat: 'chat1', env: { VPSC_LOCAL_CONTROL: '1' } });
  await assert.rejects(
    mcp.call('solo', { action: 'open', executor: 'claude', prompt: '修一下', cwd: a.projDir }),
    /不是 git 仓库.*dispatch/,
  );
  assert.equal(fakeNonGit.sessions.size, 0);

  // 情况 3：拿不到快照 / 开不了独立副本 / 节点会话
  const fakeNoSnap = makeFakeCode({ caps: { snapshot: false, worktree: true } });
  a.f.setCodeSolo(fakeNoSnap.api);
  await assert.rejects(
    mcp.call('solo', { action: 'open', executor: 'claude', prompt: '修一下', cwd: a.projDir }),
    /快照.*独立副本.*dispatch/,
  );
  assert.equal(fakeNoSnap.sessions.size, 0);

  const fakeNoWt = makeFakeCode({ caps: { snapshot: true, worktree: false } });
  a.f.setCodeSolo(fakeNoWt.api);
  await assert.rejects(
    mcp.call('solo', { action: 'open', executor: 'claude', prompt: '修一下', cwd: a.projDir }),
    /快照.*独立副本.*dispatch/,
  );
  assert.equal(fakeNoWt.sessions.size, 0);

  const fakeNode = makeFakeCode();
  a.f.setCodeSolo(fakeNode.api);
  await assert.rejects(
    mcp.call('solo', { action: 'open', executor: 'claude', prompt: '修一下', cwd: a.projDir, env: 'node:box' }),
    /节点会话.*dispatch/,
  );
  assert.equal(fakeNode.sessions.size, 0);

  // 情况 4：带了 verify 但项目未登记或节点不支持
  const fakeVerify = makeFakeCode();
  a.f.setCodeSolo(fakeVerify.api);
  await assert.rejects(
    mcp.call('solo', { action: 'open', executor: 'claude', prompt: '修一下', cwd: a.projDir, verify: 'npm run secret' }),
    /登记.*dispatch/,
  );
  assert.equal(fakeVerify.sessions.size, 0);

  const b = await setupLoopFlow(t, { verifyChecks: false, verify: ['npm test'] });
  gitRepo(b.projDir, { 'index.js': 'const x = 1;\n' }, { localAuthor: true, autocrlf: false });
  const fakeNoVC = makeFakeCode();
  b.f.setCodeSolo(fakeNoVC.api);
  const mcpB = loadBridge(b.conf, b.f.handle, { chat: 'chat1', env: { VPSC_LOCAL_CONTROL: '1' } });
  await assert.rejects(
    mcpB.call('solo', { action: 'open', executor: 'claude', prompt: '修一下', cwd: b.projDir, verify: 'npm test' }),
    /不支持.*dispatch/,
  );
  assert.equal(fakeNoVC.sessions.size, 0);

  // 情况 5：同一个目录已经有会话正在回复
  const fakeBusy = makeFakeCode({ busy: true });
  a.f.setCodeSolo(fakeBusy.api);
  await assert.rejects(
    mcp.call('solo', { action: 'open', executor: 'claude', prompt: '修一下', cwd: a.projDir }),
    /同一个目录已经有会话正在回复.*dispatch/,
  );
  assert.equal(fakeBusy.sessions.size, 0);

  // 并发 open 只成一个
  {
    const fakeRace = makeFakeCode();
    let releaseOpen;
    const origOpen = fakeRace.api.open;
    fakeRace.api.open = async (body) => {
      await new Promise((r) => { releaseOpen = r; });
      return origOpen(body);
    };
    a.f.setCodeSolo(fakeRace.api);
    const p1 = mcp.call('solo', { action: 'open', executor: 'claude', prompt: '第一笔', cwd: a.projDir });
    await waitUntil(() => Boolean(releaseOpen));
    await assert.rejects(
      mcp.call('solo', { action: 'open', executor: 'claude', prompt: '第二笔', cwd: a.projDir }),
      /同一个目录已经有会话正在回复.*dispatch/,
    );
    releaseOpen();
    await p1;
    assert.equal(fakeRace.sessions.size, 1);
  }

  // 真实 code-session 核对非 git 目录
  {
    const nonGit = await setupLoopFlow(t);
    const csNonGit = makeCodeSession({
      HOME: nonGit.root,
      CONF_DIR: nonGit.conf,
      NAME_RE: /^[\w-]+$/,
      usage: nonGit.f.usage,
      getCfg: nonGit.f.cfg,
      local: { env: { VPSC_LOCAL_CONTROL: '1' }, dirs: () => [nonGit.projDir] },
      autoBase: false,
    });
    t.after(() => csNonGit.close());
    nonGit.f.setCodeSolo(csNonGit.soloApi);
    const mcpNonGit = loadBridge(nonGit.conf, nonGit.f.handle, { chat: 'chat1', env: { VPSC_LOCAL_CONTROL: '1' } });
    await assert.rejects(
      mcpNonGit.call('solo', { action: 'open', executor: 'claude', prompt: '修一下', cwd: nonGit.projDir }),
      /不是 git 仓库.*dispatch/,
    );
    assert.equal(csNonGit._t.sessions.size, 0);
  }

  // normCode 权限档不得比 kind=code 更松，也不支持非 Code 执行者
  const fakeOk = makeFakeCode();
  a.f.setCodeSolo(fakeOk.api);
  await assert.rejects(
    mcp.call('solo', { action: 'open', executor: 'claude', prompt: '修一下', cwd: a.projDir, perm_mode: 'bypass' }),
    /权限档/,
  );
  await assert.rejects(
    mcp.call('solo', { action: 'open', executor: 'opencode', prompt: '修一下', cwd: a.projDir }),
    /没有这个执行者/,
  );
  assert.equal(fakeOk.sessions.size, 0);
});

// ---------------------------------------------------------------- 3. 来源字段、标题前缀、伪造防护与真实 code-session
test('真实 code-session：单跳在独立副本跑、带 lane/chat/单跳前缀；外部伪造不生效；非 mcp 403；用户追问不算单跳', async (t) => {
  const a = await setupLoopFlow(t);
  gitRepo(a.projDir, { 'app.js': 'const v = 1;\n' }, { localAuthor: true, autocrlf: false });

  const fakeCli = makeFakeClaudeCli(a.root, 'fake-claude-3', [
    'const args = process.argv.slice(2);',
    'if (args.includes("--help")) { console.log("--permission-prompt-tool --permission-mode acceptEdits auto plan default"); process.exit(0); }',
    'console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "sid-solo-1", model: "claude-sonnet-4-6" }));',
    'console.log(JSON.stringify({ type: "assistant", message: { usage: { input_tokens: 100, output_tokens: 20 }, content: [{ type: "text", text: "改好了" }] } }));',
    'console.log(JSON.stringify({ type: "result", session_id: "sid-solo-1", total_cost_usd: 0.02, usage: { input_tokens: 100, output_tokens: 20 } }));',
  ]);

  const cs = makeCodeSession({
    HOME: a.root,
    CONF_DIR: a.conf,
    NAME_RE: /^[\w-]+$/,
    usage: a.f.usage,
    getCfg: a.f.cfg,
    local: { env: { VPSC_LOCAL_CONTROL: '1' }, dirs: () => [a.projDir] },
    bins: { claude: fakeCli },
    autoBase: false,
  });
  t.after(() => cs.close());
  a.f.setCodeSolo(cs.soloApi);
  cs.events.on('solo_turn', (ev) => a.f.soloTurnEnded(ev));

  // 外部 HTTP 请求伪造 lane / chat / solo 不生效
  const [cCreate, created] = await cs.handle('/flow/code/session', 'POST', new URLSearchParams(),
    async () => ({
      action: 'create', executor: 'claude', cwd: a.projDir, title: '外部新建',
      lane: 'solo', chat: 'forged-chat', solo: { state: 'done', turn: 1, turnId: 'st-forged' },
    }), 'console');
  assert.equal(cCreate, 200, created.error);
  const rawCreated = cs._t.sessions.get(created.id);
  assert.equal(rawCreated.lane, undefined);
  assert.equal(rawCreated.chat, undefined);
  assert.equal(rawCreated.solo, undefined);

  const [cSend, sent] = await cs.handle('/flow/code/session', 'POST', new URLSearchParams(),
    async () => ({
      action: 'send', executor: 'claude', cwd: a.projDir, text: '普通消息',
      lane: 'solo', chat: 'forged-chat', solo: { state: 'running', turn: 1, turnId: 'st-forged' },
    }), 'console');
  assert.equal(cSend, 200, sent.error);
  const rawSent = cs._t.sessions.get(sent.id);
  assert.equal(rawSent.lane, undefined);
  assert.equal(rawSent.chat, undefined);
  assert.equal(rawSent.solo, undefined);
  await waitUntil(() => !rawSent.running && !cs.soloApi.hasActiveInDir(a.projDir));
  // 普通会话轮次不得被写入 startSeq / endSeq
  assert.equal(rawSent.turns[0].startSeq, undefined);
  assert.equal(rawSent.turns[0].endSeq, undefined);

  for (const src of ['console', 'client', 'feishu', 'relay']) {
    const [co] = await a.f.handle('/flow/act', 'POST', new URLSearchParams(),
      () => ({ chat: 'chat1', action: 'solo-open', args: { executor: 'claude', prompt: '改一下', cwd: a.projDir } }), src);
    assert.equal(co, 403, 'solo-open ' + src);
    const [cw] = await a.f.handle('/flow/act', 'POST', new URLSearchParams(),
      () => ({ chat: 'chat1', action: 'solo-wait', args: { id: 'cs00000001' } }), src);
    assert.equal(cw, 403, 'solo-wait ' + src);
  }

  const mcp = loadBridge(a.conf, a.f.handle, { chat: 'chat1', env: { VPSC_LOCAL_CONTROL: '1' } });
  const openMsg = await mcp.call('solo', {
    action: 'open', executor: 'claude', prompt: '修个错字', cwd: a.projDir, title: '修错字',
  });
  const sid = openMsg.match(/已开单跳会话 (cs[\w-]+)/)[1];
  const s = cs._t.sessions.get(sid);
  assert.equal(s.lane, 'solo');
  assert.equal(s.chat, 'chat1');
  assert.equal(s.title, '单跳：修错字');
  assert.equal(s.solo.turn, 1);
  assert.ok(s.solo.origin.forkRoot);

  await waitUntil(() => !['running', 'checking'].includes(s.solo.state));
  await a.f._t.soloMod.whenIdle(sid);
  assert.equal(s.solo.state, 'done');
  assert.equal(fs.existsSync(s.solo.origin.forkRoot), false, 'done 后独立副本应被删');

  const [cList, listBody] = await cs.handle('/flow/code/sessions', 'GET', new URLSearchParams(), null, 'console');
  assert.equal(cList, 200);
  const briefItem = listBody.list.find((x) => x.id === sid);
  assert.equal(briefItem.lane, 'solo');
  assert.equal(briefItem.chat, 'chat1');
  assert.equal(briefItem.solo.state, 'done');
  assert.equal(flowSolo.soloTitle('', '把按钮文案改成确定'), '单跳：把按钮文案改成确定');

  // 用户自己在 Code 页接着聊第 2 轮：不算单跳
  const [c2, b2] = await cs.handle('/flow/code/session', 'POST', new URLSearchParams(),
    async () => ({ action: 'send', id: sid, text: '用户再追问一句' }), 'console');
  assert.equal(c2, 200, b2.error);
  await waitUntil(() => !s.running && !cs.soloApi.hasActiveInDir(a.projDir));

  const rows = fs.readFileSync(path.join(a.conf, 'flow', 'usage.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  const codeRows = rows.filter((r) => r.kind === 'code');
  assert.ok(codeRows.length >= 3);
  assert.ok(codeRows.every((r) => typeof r.status === 'string' && r.status));
  const soloCodeRows = codeRows.filter((r) => r.lane === 'solo');
  assert.equal(soloCodeRows.length, 1);
  assert.equal(soloCodeRows[0].id, sid);
  assert.equal(soloCodeRows[0].chat, 'chat1');
  assert.equal(soloCodeRows[0].status, 'completed');
  const soloOutcomeRows = rows.filter((r) => r.kind === 'solo');
  assert.equal(soloOutcomeRows.length, 1);
  assert.equal(soloOutcomeRows[0].id, sid);
  assert.equal(soloOutcomeRows[0].chat, 'chat1');
  assert.equal(soloOutcomeRows[0].outcome, 'done');
  assert.equal('reason' in soloOutcomeRows[0], false);
  assert.equal('job' in soloOutcomeRows[0], false);
  assert.equal(soloOutcomeRows[0].files, 0);
});

// ---------------------------------------------------------------- 4. 检查逻辑逐条测试
test('检查每条规则：被停、没跑完、清单算不出、碰红线（含 .vpsc/ 和子目录前缀）、20/21 文件、400/401 行、验收没过/超时、全过；全程不调 rewind/revertTurn', async (t) => {
  const rewindSpy = t.mock.method(codeView, 'restoreToCommit');
  const revertSpy = t.mock.method(codeView, 'revertTurn');

  const FAKE_SNAP = 'c'.repeat(40);
  async function runCase({
    cwd,
    subdir = '',
    redlinesFile = null,
    verify = '',
    verifyResp = null,
    turnStatus = 'completed',
    forkPatchFail = false,
    changedFiles = [],
    createFail = '',
    interruptDuringVerify = false,
  }) {
    const a = await setupLoopFlow(t, { verify: verify ? [verify] : [] });
    const repoRoot = cwd || a.projDir;
    if (!fs.existsSync(path.join(repoRoot, '.git'))) {
      gitRepo(repoRoot, { 'README.md': '# demo\n' }, { localAuthor: true, autocrlf: false });
    }
    if (redlinesFile) {
      fs.mkdirSync(path.join(repoRoot, '.vpsc'), { recursive: true });
      fs.writeFileSync(path.join(repoRoot, '.vpsc', 'redlines.json'), JSON.stringify(redlinesFile));
    }
    const workDir = subdir ? path.join(repoRoot, subdir) : repoRoot;
    if (subdir && !fs.existsSync(workDir)) fs.mkdirSync(workDir, { recursive: true });

    const fake = makeFakeCode();
    const createdJobs = [];
    const usageRecords = [];
    let verifyCalled = 0;

    // 构造模拟副本文件（供 bringBack 在全过路径下写入），原目录不动
    const copyRoot = path.join(a.root, 'fake-copy');
    fs.mkdirSync(copyRoot, { recursive: true });
    const repoFiles = changedFiles.map((f) => ({
      ...f,
      path: subdir && !f.path.startsWith(subdir + '/') && !f.path.startsWith('.vpsc/') ? `${subdir}/${f.path}` : f.path,
    }));
    for (const f of repoFiles) {
      const full = path.join(copyRoot, ...f.path.split('/'));
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, 'copy:' + f.path + '\n');
    }

    const solo = flowSolo.makeSolo({
      HOME: a.root,
      now: a.now,
      normCode: (b) => ({
        executor: b.executor || 'claude',
        prompt: b.prompt || '做一下',
        node: 'local-pc',
        project: 'demo',
        subdir,
        cwd: 'node:local-pc/demo',
        permMode: b.perm_mode || 'auto',
        model: b.model || '',
        effort: b.effort || '',
      }),
      resolveProject: () => ({ id: 'demo', path: repoRoot }),
      canVerify: async () => ({ ok: true }),
      runVerify: async (_target, _cmd, _limitMs, shouldStop) => {
        verifyCalled++;
        if (interruptDuringVerify) {
          const cur = [...fake.sessions.values()][0];
          cur.msgs.push({ n: 99, role: 'user', text: '我来接着聊', turnN: 2 });
          cur.turns.push({ n: 2, status: 'running' });
          assert.equal(shouldStop(), true);
          return { ok: true, code: 0, yielded: true };
        }
        a.advance(3000);
        return verifyResp || { ok: true, code: 0, timedOut: false, out: 'ok' };
      },
      createJob: async (fields, opts) => {
        if (createFail) throw new Error(createFail);
        const j = { id: 'job-' + (createdJobs.length + 1), fields, opts };
        createdJobs.push(j);
        return j;
      },
      usage: { record: async (r) => { usageRecords.push(r); } },
      getCode: () => fake.api,
      verifyMs: 1000,
      gitOps: {
        inspect: (dir) => codeView.resolveGitRoot(dir),
        hasCommit: async (_top, sha) => Boolean(sha && /^[0-9a-f]{40,64}$/i.test(sha)),
        forkPatch: async () => {
          if (forkPatchFail) throw new Error('快照计算失败');
          return { patch: Buffer.alloc(0), files: repoFiles };
        },
        // 检查时的副本快照：假提交号 FAKE_SNAP，内容就是模拟副本里的文件（base 里都没有，所以都是新增）
        snapshotFork: async () => {
          if (forkPatchFail) throw new Error('快照计算失败');
          return { commit: FAKE_SNAP, files: repoFiles.map((f) => ({ ...f, st: 'A' })) };
        },
        lsTreeBlobs: async () => new Map(),
        readBaseState: async (_top, commit, rel) => (commit === FAKE_SNAP ? flowSolo.readDiskState(copyRoot, rel) : { kind: 'absent' }),
      },
    });

    const opened = await solo.open(
      { source: 'mcp', chat: 'chat1', via: '工作流页对话' },
      { executor: 'claude', prompt: '小改动需求', cwd: repoRoot, subdir, model: 'claude-sonnet', effort: 'medium', verify },
    );
    const s = fake.sessions.get(opened.id);
    s.forkOf.root = copyRoot;
    s.solo.origin.forkRoot = copyRoot;
    s.running = false;
    s.status = turnStatus === 'completed' ? 'idle' : turnStatus;
    s.turns[0] = {
      n: 1,
      soloTurnId: s.solo.turnId,
      status: turnStatus,
      startCommit: 'a'.repeat(40),
      endCommit: 'b'.repeat(40),
      changedSource: 'snapshot',
      changedFiles: repoFiles,
    };
    s.msgs.push({ n: 2, role: 'assistant', text: '处理完了', turnN: 1, soloTurnId: s.solo.turnId });
    a.advance(5000);
    await solo.onTurnEnded({ sessionId: s.id, turn: 1, soloTurnId: s.solo.turnId, status: turnStatus });
    return { s, fake, createdJobs, usageRecords, verifyCalled };
  }

  // (1) 被停 -> stopped
  {
    const r = await runCase({ turnStatus: 'stopped', changedFiles: [{ st: 'M', path: 'a.js', add: 1, del: 0 }] });
    assert.equal(r.s.solo.state, 'stopped');
    assert.equal(r.createdJobs.length, 0);
    assert.equal(r.usageRecords.length, 1);
    assert.equal(r.usageRecords[0].outcome, 'stopped');
    assert.equal('reason' in r.usageRecords[0], false);
    assert.equal('job' in r.usageRecords[0], false);
  }

  // (2) 没跑完（failed / disconnected / interrupted）-> 直接改派，删副本
  for (const st of ['failed', 'disconnected', 'interrupted']) {
    const r = await runCase({ turnStatus: st, changedFiles: [{ st: 'M', path: 'a.js', add: 1, del: 0 }] });
    assert.equal(r.s.solo.state, 'escalated', st);
    assert.equal(r.s.solo.reason, '执行者没跑完', st);
    assert.equal(r.createdJobs.length, 1, st);
    assert.equal(r.fake.droppedCopies.length, 1, st);
    assert.equal(r.usageRecords[0].outcome, 'escalated', st);
    assert.equal(r.usageRecords[0].reason, 'failed', st);
    assert.equal(r.usageRecords[0].job, r.createdJobs[0].id, st);
  }

  // (3) forkPatch 算不出 -> files，直接改派并删副本
  {
    const r = await runCase({ forkPatchFail: true, changedFiles: [] });
    assert.equal(r.s.solo.state, 'escalated');
    assert.equal(r.s.solo.reason, '拿不到可靠的改动清单');
    assert.equal(r.createdJobs.length, 1);
    assert.equal(r.fake.droppedCopies.length, 1);
    assert.equal(r.usageRecords[0].reason, 'files');
  }

  // (4a) 碰红线：改了 .vpsc/
  {
    const r = await runCase({ changedFiles: [{ st: 'M', path: '.vpsc/redlines.json', add: 2, del: 1 }] });
    assert.equal(r.s.solo.state, 'escalated');
    assert.match(r.s.solo.reason, /\.vpsc\//);
    assert.equal(r.usageRecords[0].reason, 'redline');
    assert.equal(r.verifyCalled, 0);
  }

  // (4b) 碰红线：子目录先补前缀再匹配仓库根红线规则
  {
    const r = await runCase({
      subdir: 'packages/core',
      redlinesFile: {
        version: 1,
        rules: [{ id: 'auth', title: '认证核心', paths: ['packages/core/auth/**'], risk: '涉及登录鉴权' }],
      },
      changedFiles: [{ st: 'M', path: 'auth/token.js', add: 3, del: 1 }],
    });
    assert.equal(r.s.solo.state, 'escalated');
    assert.match(r.s.solo.reason, /认证核心/);
    assert.match(r.s.solo.reason, /packages\/core\/auth\/token\.js/);
    assert.equal(r.usageRecords[0].reason, 'redline');
  }

  // (4c) 子目录不命中红线时通过
  {
    const r = await runCase({
      subdir: 'packages/core',
      redlinesFile: {
        version: 1,
        rules: [{ id: 'auth', title: '认证核心', paths: ['packages/core/auth/**'] }],
      },
      changedFiles: [{ st: 'M', path: 'ui/button.js', add: 3, del: 1 }],
    });
    assert.equal(r.s.solo.state, 'done');
  }

  // 只根据 Git 清单检查，Windows 上也能覆盖 mode 为 120000 的文件。
  for (const [file, reason] of [
    [{ path: 'remote/flow.js' }, /受保护/],
    [{ path: 'lib/login.ts' }, /受保护/],
    [{ path: 'package.json' }, /依赖/],
    [{ path: 'run.sh' }, /脚本/],
    [{ path: 'secret.js' }, /密钥/],
    [{ path: '.claude_work/settings.local.json' }, /Claude/],
    [{ path: 'config/.MCP.JSON' }, /MCP/],
    [{ path: 'src/to-config', mode: '120000' }, /符号链接/],
    [{ path: 'sub/.VpSc/a' }, /\.vpsc/],
  ]) {
    const r = await runCase({ changedFiles: [file], verify: 'npm test' });
    assert.equal(r.s.solo.state, 'escalated', file.path);
    assert.match(r.s.solo.reason, reason);
    assert.equal(r.verifyCalled, 0);
    assert.equal(r.createdJobs.length, 1);
  }

  // (5a) 改动量：20 个文件过，21 个文件不过
  {
    const files20 = Array.from({ length: 20 }, (_, i) => ({ st: 'A', path: `f${i}.js`, add: 1, del: 0 }));
    const ok20 = await runCase({ changedFiles: files20 });
    assert.equal(ok20.s.solo.state, 'done');
    assert.equal(ok20.usageRecords[0].files, 20);

    const files21 = Array.from({ length: 21 }, (_, i) => ({ st: 'A', path: `f${i}.js`, add: 1, del: 0 }));
    const fail21 = await runCase({ changedFiles: files21 });
    assert.equal(fail21.s.solo.state, 'escalated');
    assert.match(fail21.s.solo.reason, /21 个文件/);
    assert.equal(fail21.usageRecords[0].reason, 'size');
  }

  // (5b) 改动量：400 行过，401 行不过
  {
    const ok400 = await runCase({ changedFiles: [{ st: 'A', path: 'a.js', add: 250, del: 150 }] });
    assert.equal(ok400.s.solo.state, 'done');

    const fail401 = await runCase({ changedFiles: [{ st: 'A', path: 'a.js', add: 251, del: 150 }] });
    assert.equal(fail401.s.solo.state, 'escalated');
    assert.match(fail401.s.solo.reason, /401 行/);
    assert.equal(fail401.usageRecords[0].reason, 'size');
  }

  // (6a) 验收没过（非零退出码）-> 改派
  {
    const r = await runCase({
      verify: 'npm test',
      verifyResp: { ok: false, code: 1, timedOut: false, out: 'FAIL' },
      changedFiles: [],
    });
    assert.equal(r.s.solo.state, 'escalated');
    assert.match(r.s.solo.reason, /验收没过/);
    assert.equal(r.createdJobs.length, 1);
    assert.equal(r.usageRecords[0].reason, 'verify');
  }

  // (6b) 验收超时 -> 改派
  {
    const r = await runCase({
      verify: 'npm test',
      verifyResp: { ok: false, code: null, timedOut: true, out: '' },
      changedFiles: [{ st: 'A', path: 'a.js', add: 2, del: 1 }],
    });
    assert.equal(r.s.solo.state, 'escalated');
    assert.match(r.s.solo.reason, /验收没过.*超时/);
    assert.equal(r.usageRecords[0].reason, 'verify');
  }

  // (7) 全过（带验收通过 + 有改动）-> 带回 + done + 删副本
  {
    const r = await runCase({
      verify: 'npm test',
      verifyResp: { ok: true, code: 0, timedOut: false, out: 'pass' },
      changedFiles: [{ st: 'A', path: 'a.js', add: 5, del: 2 }],
    });
    assert.equal(r.s.solo.state, 'done');
    assert.equal(r.s.solo.verifyResult.ok, true);
    assert.equal(r.createdJobs.length, 0);
    assert.equal(r.fake.droppedCopies.length, 1);
    assert.equal(r.usageRecords[0].outcome, 'done');
    assert.equal(r.usageRecords[0].files, 1);
    assert.equal(r.usageRecords[0].secs, 8);
  }

  // (8) 派单被拒 -> stuck/dispatch，副本留着
  {
    const r = await runCase({
      verify: 'npm test',
      verifyResp: { ok: false, code: 1 },
      changedFiles: [{ st: 'A', path: 'a.js', add: 1, del: 0 }],
      createFail: '目标节点已离线',
    });
    assert.equal(r.s.solo.state, 'stuck');
    assert.match(r.s.solo.reason, /改派任务单被拒.*目标节点已离线/);
    assert.equal(r.fake.droppedCopies.length, 0, '派单被拒时副本必须留着');
    assert.equal(r.usageRecords[0].outcome, 'stuck');
    assert.equal(r.usageRecords[0].reason, 'dispatch');
    assert.equal('job' in r.usageRecords[0], false);
  }

  // (9) 检查期间用户又发了消息 -> 不带回不改派，stuck/busy，副本留着
  {
    const r = await runCase({
      verify: 'npm test',
      interruptDuringVerify: true,
      changedFiles: [{ st: 'A', path: 'a.js', add: 1, del: 0 }],
    });
    assert.equal(r.s.solo.state, 'stuck');
    assert.equal(r.s.solo.reason, flowSolo.USER_TAKEOVER_REASON);
    assert.equal(r.createdJobs.length, 0);
    assert.equal(r.fake.droppedCopies.length, 0, '用户接管后副本必须留着');
    assert.equal(r.usageRecords[0].outcome, 'stuck');
    assert.equal(r.usageRecords[0].reason, 'busy');
  }

  assert.equal(rewindSpy.mock.callCount(), 0);
  assert.equal(revertSpy.mock.callCount(), 0);
});

// ---------------------------------------------------------------- 5. 真 git 独立副本改派、字段校验、用户接管、全程不调 rewind/revertTurn
test('真 git 独立副本：验收失败不碰原目录直接改派并删副本、派单字段齐全、全程绝不调 rewind/restoreToCommit/revertTurn', async (t) => {
  const rewindSpy = t.mock.method(codeView, 'restoreToCommit');
  const revertSpy = t.mock.method(codeView, 'revertTurn');

  // 静态核对：flow-solo.js 全程不含 rewind / restoreToCommit / revertTurn
  const soloSrc = fs.readFileSync(require.resolve('../flow-solo.js'), 'utf8');
  assert.doesNotMatch(soloSrc, /\brewind\b|\brewindSession\b|\brestoreToCommit\b|\brevertTurn\b/);

  // 场景 A：真 git 副本内验收失败 -> 原目录逐字节不变、派正常写单、副本被删、kind:solo 与 kind:job(soloFrom) 用量齐全
  {
    const failCmd = nodeVerifyCmd('process.exit(1)');
    const a = await setupLoopFlow(t, { verify: [failCmd] });
    gitRepo(a.projDir, { 'app.js': 'const v = 1;\n' }, { localAuthor: true, autocrlf: false });
    const cs = makeCodeSession({
      HOME: a.root, CONF_DIR: a.conf, NAME_RE: /^[\w-]+$/, usage: a.f.usage, getCfg: a.f.cfg,
      local: { env: { VPSC_LOCAL_CONTROL: '1' }, dirs: () => [a.projDir] }, autoBase: false,
    });
    t.after(() => cs.close());
    a.f.setCodeSolo(cs.soloApi);

    const fx = await createRealSoloFixture({
      conf: a.conf, cs, origDir: a.projDir, executor: 'codex', model: 'gpt-5-codex', effort: 'high',
      verify: failCmd, prompt: '把版本号从 1 改成 2', nowMs: a.now(),
    });
    // 只改副本，原目录绝不碰
    fs.writeFileSync(path.join(fx.wt.cwd, 'app.js'), 'const v = 2;\n');
    fs.writeFileSync(path.join(fx.wt.cwd, 'extra.js'), 'module.exports = 2;\n');

    await a.f.soloTurnEnded({ sessionId: fx.sid, turn: 1, soloTurnId: fx.turnId, status: 'completed' });

    // 原目录逐字节不变，副本已被删
    assert.equal(fs.readFileSync(path.join(a.projDir, 'app.js'), 'utf8'), 'const v = 1;\n');
    assert.equal(fs.existsSync(path.join(a.projDir, 'extra.js')), false);
    assert.equal(fs.existsSync(fx.wt.root), false, 'escalated 后副本应被删');
    assert.equal(fx.session.solo.state, 'escalated');
    assert.ok(fx.session.solo.job);

    const job = a.f._t.jobs().find((j) => j.id === fx.session.solo.job);
    assert.ok(job);
    assert.equal(job.mode, 'write');
    assert.equal(job.noBatch, true);
    assert.equal(job.from, 'claude');
    assert.equal(job.chat, 'chat1');
    assert.equal(job.soloFrom, fx.sid);
    assert.equal(job.parent, '');
    assert.equal(job.carry, '');
    assert.equal(job.executor, 'codex');
    assert.equal(job.model, 'gpt-5-codex');
    assert.equal(job.effort, 'high');
    assert.equal(job.verify, failCmd);
    assert.equal(job.cwd, 'node:local-pc/demo');
    assert.ok(job.fixedTarget?.realCwd && job.fixedTarget?.gitTop && job.fixedTarget?.gitCommonDir);
    assert.match(job.prompt, /^把版本号从 1 改成 2/);
    assert.match(job.prompt, /（这件事先走了单跳没做成，原因：验收没过（退出码 1）。原目录未改动，请从头做。）$/);

    // 批准开跑并回报结果 -> kind:'job' 用量带 soloFrom
    const [, detail] = await a.f.handle('/flow/job', 'GET', new URLSearchParams({ id: job.id }), null, 'console');
    const approveBody = { action: 'node-approve', id: job.id, specHash: require('../node-proto.js').specHash(detail.start) };
    const [cApprove, bApprove] = await a.f.handle('/flow/window-action', 'POST', new URLSearchParams(),
      () => ({ ...approveBody, windowProof: a.signer.sign(approveBody) }), 'console');
    assert.equal(cApprove, 200, bApprove.error);
    const claimed = await a.f.nodes.handle('local-pc', '/node/poll', { v: 1, running: [] });
    assert.ok(claimed.jobs?.some((x) => x.id === job.id));
    await a.f.nodes.handle('local-pc', '/node/result', {
      v: 1, id: job.id, attempt: 1, status: 'ok', answer: '已从头做好', files: [], verifies: [], rounds: 1,
    });

    const rows = fs.readFileSync(path.join(a.conf, 'flow', 'usage.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    const soloRow = rows.find((r) => r.kind === 'solo' && r.id === fx.sid);
    assert.equal(soloRow.outcome, 'escalated');
    assert.equal(soloRow.reason, 'verify');
    assert.equal(soloRow.job, job.id);
    assert.equal(soloRow.files, 2);

    const jobRow = rows.find((r) => r.kind === 'job' && r.id === job.id);
    assert.equal(jobRow.soloFrom, fx.sid);

    // 外部伪造 soloFrom / fixedTarget 不生效
    const plainJob = await a.f._t.create({
      executor: 'codex', node: 'local-pc', project: 'demo', cwd: 'node:local-pc/demo',
      mode: 'read', from: 'claude', chat: 'chat1', prompt: '只读检查',
      soloFrom: 'forged-sid', fixedTarget: { realCwd: '/forged' },
    });
    assert.equal(plainJob.soloFrom, undefined);
    assert.equal(plainJob.fixedTarget, undefined);
  }

  // 场景 D：副本坏掉导致 forkPatch 算不出清单 -> 原目录未碰，直接改派（reason='files'）并清副本
  {
    const d = await setupLoopFlow(t);
    gitRepo(d.projDir, { 'app.js': 'const v = 1;\n' }, { localAuthor: true, autocrlf: false });
    const cs = makeCodeSession({
      HOME: d.root, CONF_DIR: d.conf, NAME_RE: /^[\w-]+$/, usage: d.f.usage, getCfg: d.f.cfg,
      local: { env: { VPSC_LOCAL_CONTROL: '1' }, dirs: () => [d.projDir] }, autoBase: false,
    });
    t.after(() => cs.close());
    d.f.setCodeSolo(cs.soloApi);

    const fx = await createRealSoloFixture({ conf: d.conf, cs, origDir: d.projDir, nowMs: d.now() });
    // 删除副本目录使 forkPatch 算不出清单
    fs.rmSync(fx.wt.root, { recursive: true, force: true });

    await d.f.soloTurnEnded({ sessionId: fx.sid, turn: 1, soloTurnId: fx.turnId, status: 'completed' });
    assert.equal(fx.session.solo.state, 'escalated');
    assert.equal(fx.session.solo.reasonCode, 'files');
    assert.equal(d.f._t.jobs().length, 1);
    assert.equal(fs.readFileSync(path.join(d.projDir, 'app.js'), 'utf8'), 'const v = 1;\n');
  }

  // 场景 E：检查期间（副本内跑验收时）用户在单跳会话里发消息 -> 不带回不改派，stuck/busy，副本留着
  {
    const gateFile = path.join(temp(t, 'solo-gate-e-'), 'go');
    const startedFile = gateFile + '.started';
    const waitCmd = nodeVerifyCmd(`
      const fs = require('fs');
      fs.writeFileSync(${JSON.stringify(startedFile)}, '1');
      const iv = setInterval(() => { if (fs.existsSync(${JSON.stringify(gateFile)})) { clearInterval(iv); process.exit(0); } }, 30);
    `);
    const e = await setupLoopFlow(t, { verify: [waitCmd] });
    gitRepo(e.projDir, { 'app.js': 'const v = 1;\n' }, { localAuthor: true, autocrlf: false });
    const fakeCli = makeFakeClaudeCli(e.root, 'fake-claude-5e', [
      'const args = process.argv.slice(2);',
      'if (args.includes("--help")) { console.log("--permission-prompt-tool --permission-mode acceptEdits auto plan default"); process.exit(0); }',
      'console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "sid-busy-1", model: "claude-sonnet-4-6" }));',
      'console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "收到追问" }] } }));',
      'console.log(JSON.stringify({ type: "result", session_id: "sid-busy-1", total_cost_usd: 0.01 }));',
    ]);
    const cs = makeCodeSession({
      HOME: e.root, CONF_DIR: e.conf, NAME_RE: /^[\w-]+$/, usage: e.f.usage, getCfg: e.f.cfg,
      local: { env: { VPSC_LOCAL_CONTROL: '1' }, dirs: () => [e.projDir] }, bins: { claude: fakeCli }, autoBase: false,
    });
    t.after(() => cs.close());
    e.f.setCodeSolo(cs.soloApi);

    const fx = await createRealSoloFixture({
      conf: e.conf, cs, origDir: e.projDir, executor: 'claude', verify: waitCmd, nowMs: e.now(),
    });
    fs.writeFileSync(path.join(fx.wt.cwd, 'app.js'), 'const v = 2;\n');

    const checking = e.f.soloTurnEnded({ sessionId: fx.sid, turn: 1, soloTurnId: fx.turnId, status: 'completed' });
    await waitUntil(() => fs.existsSync(startedFile), 8000);
    assert.equal(fx.session.solo.state, 'checking');

    // 用户在单跳会话里发消息
    const [cSend] = await cs.handle('/flow/code/session', 'POST', new URLSearchParams(),
      async () => ({ action: 'send', id: fx.sid, text: '等下我自己接着改' }), 'console');
    assert.equal(cSend, 200);
    await waitUntil(() => !fx.session.running);
    fs.writeFileSync(gateFile, 'go');
    await checking;

    assert.equal(fx.session.solo.state, 'stuck');
    assert.equal(fx.session.solo.reasonCode, 'busy');
    assert.equal(fx.session.solo.reason, flowSolo.USER_TAKEOVER_REASON);
    assert.equal(e.f._t.jobs().length, 0);
    assert.equal(fs.readFileSync(path.join(e.projDir, 'app.js'), 'utf8'), 'const v = 1;\n', '原目录不得被带回');
    assert.equal(fs.readFileSync(path.join(fx.wt.cwd, 'app.js'), 'utf8'), 'const v = 2;\n', '改动留在副本里');
  }

  assert.equal(rewindSpy.mock.callCount(), 0, '全程绝不调用 restoreToCommit');
  assert.equal(revertSpy.mock.callCount(), 0, '全程绝不调用 revertTurn');
});

// ---------------------------------------------------------------- 6. wait 各状态首行、截断、50 文件上限、跨对话隔离、取消改派单、无 turnId 拒绝
test('wait：各状态首行、4000 字截断、50 文件上限、跨对话/无 turnId 统一读不到、已取消改派单不提示继续等、seconds 上下限', async (t) => {
  const a = await setupLoopFlow(t);
  gitRepo(a.projDir, { 'a.js': '1\n' }, { localAuthor: true, autocrlf: false });
  const fake = makeFakeCode();
  a.f.setCodeSolo(fake.api);

  const sid = 'cs-wait-demo';
  const turnId = 'st-wait-1';
  const baseSession = {
    id: sid, title: '单跳：等结果', executor: 'claude', env: 'local', cwd: a.projDir,
    pick: '', model: 'claude-sonnet', effort: '', permMode: 'auto', isGit: true,
    running: true, status: 'running', pendingApproval: null, pendingQuestion: null,
    lane: 'solo', chat: 'chat1',
    solo: {
      state: 'running', reason: '', reasonCode: '', verify: 'npm test', verifyResult: null,
      result: null, job: '', jobCancelled: false, turn: 1, turnId, openedAt: a.now(),
    },
    msgs: [{ n: 1, role: 'user', text: '做', turnN: 1, soloTurnId: turnId }],
    turns: [{ n: 1, soloTurnId: turnId, status: 'running', changedFiles: [] }],
    queue: [], createdAt: a.now(), upd: a.now(),
  };
  fake.sessions.set(sid, baseSession);
  fake.sessions.set('cs-plain-1', { ...baseSession, id: 'cs-plain-1', lane: undefined, solo: undefined });
  fake.sessions.set('cs-other-chat', { ...baseSession, id: 'cs-other-chat', chat: 'chat2' });
  fake.sessions.set('cs-no-turnid', { ...baseSession, id: 'cs-no-turnid', solo: { ...baseSession.solo, turnId: '' } });

  let fakeNow = Date.UTC(2026, 11, 15, 4, 0, 0);
  const clock = { now: () => fakeNow, advance: (ms) => { fakeNow += ms; } };
  const mcp1 = loadBridge(a.conf, a.f.handle, { chat: 'chat1', env: { VPSC_LOCAL_CONTROL: '1' }, clock });
  const mcpNoChat = loadBridge(a.conf, a.f.handle, { chat: '', env: { VPSC_LOCAL_CONTROL: '1' }, clock });

  const rOther = await mcp1.call('solo', { action: 'wait', id: 'cs-other-chat', seconds: 0 });
  const rMissing = await mcp1.call('solo', { action: 'wait', id: 'cs-not-found', seconds: 0 });
  const rPlain = await mcp1.call('solo', { action: 'wait', id: 'cs-plain-1', seconds: 0 });
  const rNoTurnId = await mcp1.call('solo', { action: 'wait', id: 'cs-no-turnid', seconds: 0 });
  const rNoChat = await mcpNoChat.call('solo', { action: 'wait', id: sid, seconds: 0 });
  assert.equal(new Set([rOther, rMissing, rPlain, rNoTurnId, rNoChat]).size, 1);
  assert.equal(rOther, flowSolo.UNREADABLE);

  const reqBefore = mcp1.requests.length;
  const wRun0 = await mcp1.call('solo', { action: 'wait', id: sid, seconds: 0 });
  assert.equal(wRun0.split('\n')[0], '在做');
  assert.doesNotMatch(wRun0, /等了.*秒/);
  assert.equal(mcp1.requests.length - reqBefore, 1);

  assert.equal(flowSolo.clampSeconds(undefined), 300);
  assert.equal(flowSolo.clampSeconds(0), 0);
  assert.equal(flowSolo.clampSeconds(-20), 0);
  assert.equal(flowSolo.clampSeconds(1500), 1500);
  assert.equal(flowSolo.clampSeconds(9999), 1500);
  const wNeg = await mcp1.call('solo', { action: 'wait', id: sid, seconds: -5 });
  assert.equal(wNeg.split('\n')[0], '在做');
  assert.doesNotMatch(wNeg, /等了.*秒/);

  const wTimeout12 = await mcp1.call('solo', { action: 'wait', id: sid, seconds: 12 });
  assert.equal(wTimeout12.split('\n')[0], '在做');
  assert.match(wTimeout12, /等了 12 秒还没结束/);
  const wTimeoutCap = await mcp1.call('solo', { action: 'wait', id: sid, seconds: 9999 });
  assert.match(wTimeoutCap, /等了 1500 秒还没结束/);

  baseSession.pendingApproval = { aid: 'a1', title: '执行命令' };
  const tBeforeWait = fakeNow;
  const wApprove = await mcp1.call('solo', { action: 'wait', id: sid, seconds: 300 });
  assert.equal(wApprove.split('\n')[0], '在等你批准或回答，请到 Code 页处理');
  assert.equal(fakeNow, tBeforeWait);
  baseSession.pendingApproval = null;
  baseSession.pendingQuestion = { qid: 'q1' };
  const wQuestion = await mcp1.call('solo', { action: 'wait', id: sid, seconds: 300 });
  assert.equal(wQuestion.split('\n')[0], '在等你批准或回答，请到 Code 页处理');
  baseSession.pendingQuestion = null;

  baseSession.solo.state = 'checking';
  baseSession.running = false;
  assert.equal((await mcp1.call('solo', { action: 'wait', id: sid, seconds: 0 })).split('\n')[0], '在检查');

  baseSession.solo.state = 'stopped';
  assert.equal((await mcp1.call('solo', { action: 'wait', id: sid, seconds: 300 })).split('\n')[0], '被停了');

  baseSession.solo.state = 'stuck';
  baseSession.solo.reason = '原目录变了，改动留在副本里，没有带回';
  assert.equal((await mcp1.call('solo', { action: 'wait', id: sid, seconds: 300 })).split('\n')[0], '卡住了：原目录变了，改动留在副本里，没有带回');

  baseSession.solo.state = 'escalated';
  baseSession.solo.job = 'j9876';
  baseSession.solo.jobCancelled = false;
  baseSession.solo.reason = '验收没过（退出码 1）';
  assert.equal((await mcp1.call('solo', { action: 'wait', id: sid, seconds: 300 })).split('\n')[0], '已改派成任务单 j9876，接着用 wait 等它');

  baseSession.solo.jobCancelled = true;
  baseSession.solo.reason = '改派单已被取消';
  const wEscCancelled = await mcp1.call('solo', { action: 'wait', id: sid, seconds: 300 });
  assert.equal(wEscCancelled.split('\n')[0], '改派单 j9876 已被取消');
  assert.doesNotMatch(wEscCancelled, /接着用 wait 等它/);

  // 做成了：读冻结结果，4000 字恰好不截断，4001 字截断，55 个文件只列前 50 个
  baseSession.solo.state = 'done';
  baseSession.solo.verifyResult = { ok: true, code: 0 };
  const files55 = [
    { st: 'A', path: 'new-0.js', add: 1, del: 0 },
    { st: 'D', path: 'old-1.js', add: 0, del: 1 },
    { st: 'R', from: 'from-2.js', path: 'to-2.js', add: 0, del: 0 },
    ...Array.from({ length: 52 }, (_, i) => ({ st: 'M', path: `mod-${i + 3}.js`, add: 1, del: 0 })),
  ];
  baseSession.solo.result = { reply: '中'.repeat(4000), files: files55, fileCount: 55, verifyResult: { ok: true, code: 0 } };
  const wDone4000 = await mcp1.call('solo', { action: 'wait', id: sid, seconds: 300 });
  assert.equal(wDone4000.split('\n')[0], '做成了');
  assert.match(wDone4000, /验收 `npm test`：通过/);
  assert.match(wDone4000, /改动文件（55 个，仅列出前 50 个）/);
  assert.match(wDone4000, /- A new-0\.js/);
  assert.match(wDone4000, /- D old-1\.js/);
  assert.match(wDone4000, /- R from-2\.js → to-2\.js/);
  assert.equal(wDone4000.split('\n').filter((l) => /^- [AMDRC] /.test(l)).length, 50);
  assert.doesNotMatch(wDone4000, /已截断/);
  assert.doesNotMatch(wDone4000, /sourceId=/);
  assert.ok(wDone4000.includes('中'.repeat(4000)));

  baseSession.solo.result.reply = '字'.repeat(4001);
  const wDone4001 = await mcp1.call('solo', { action: 'wait', id: sid, seconds: 300 });
  assert.match(wDone4001, /已截断，全文共 4001 字，最多显示 4000 字/);
  assert.equal(wDone4001.includes('字'.repeat(4001)), false);
  assert.ok(wDone4001.includes('字'.repeat(4000)));
});

// ---------------------------------------------------------------- 7. 用量全部代号与字段契约自检
test('用量：kind:solo 各种结局和全部 9 个代号字段完全符合契约', () => {
  assert.deepEqual(
    [...flowSolo.REASON_CODES],
    ['failed', 'files', 'redline', 'size', 'verify', 'conflict', 'dispatch', 'busy', 'restart'],
  );
  const turnId = 'st-usage-1';
  const base = {
    id: 'cs12345678',
    lane: 'solo',
    chat: 'c-abc',
    executor: 'codex',
    model: 'gpt-5-codex',
    pick: 'gpt-5-codex',
    turns: [{ n: 1, soloTurnId: turnId, changedFiles: [{ st: 'M', path: 'a.js' }, { st: 'A', path: 'b.js' }] }],
  };
  const doneRec = flowSolo.usageRecord({
    ...base,
    solo: { state: 'done', reasonCode: '', job: '', turn: 1, turnId, openedAt: 1000, finishedAt: 16000 },
  });
  assert.deepEqual(doneRec, {
    kind: 'solo', id: 'cs12345678', chat: 'c-abc', executor: 'codex', model: 'gpt-5-codex',
    outcome: 'done', secs: 15, files: 2,
  });

  const stopRec = flowSolo.usageRecord({
    ...base,
    solo: { state: 'stopped', reasonCode: 'ignored', job: '', turn: 1, turnId, openedAt: 1000, finishedAt: 5000 },
  });
  assert.deepEqual(stopRec, {
    kind: 'solo', id: 'cs12345678', chat: 'c-abc', executor: 'codex', model: 'gpt-5-codex',
    outcome: 'stopped', secs: 4, files: 2,
  });

  for (const code of ['failed', 'files', 'redline', 'size', 'verify']) {
    const escRec = flowSolo.usageRecord({
      ...base,
      solo: { state: 'escalated', reasonCode: code, job: 'j1', turn: 1, turnId, openedAt: 1000, finishedAt: 11000 },
    });
    assert.deepEqual(escRec, {
      kind: 'solo', id: 'cs12345678', chat: 'c-abc', executor: 'codex', model: 'gpt-5-codex',
      outcome: 'escalated', reason: code, job: 'j1', secs: 10, files: 2,
    });
  }

  for (const code of ['conflict', 'dispatch', 'busy', 'restart']) {
    const stuckRec = flowSolo.usageRecord({
      ...base,
      solo: { state: 'stuck', reasonCode: code, job: '', turn: 1, turnId, openedAt: 1000, finishedAt: 9000 },
    });
    assert.deepEqual(stuckRec, {
      kind: 'solo', id: 'cs12345678', chat: 'c-abc', executor: 'codex', model: 'gpt-5-codex',
      outcome: 'stuck', reason: code, secs: 8, files: 2,
    });
  }
});

// ---------------------------------------------------------------- 8. 部署清单与相对 require 自查
test('部署清单：tools/deploy.js 的 FILES 含 flow-solo.js，且相对 require 自查通过', () => {
  const root = path.resolve(__dirname, '../..');
  const deploySrc = fs.readFileSync(path.join(root, 'tools/deploy.js'), 'utf8');
  const match = deploySrc.match(/const FILES = \[([^\]]*)\]/);
  assert.ok(match);
  const files = [...match[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
  assert.ok(files.includes('flow-solo.js'), 'deploy FILES 缺少 flow-solo.js');
  const full = path.join(root, 'remote', 'flow-solo.js');
  assert.ok(fs.existsSync(full), 'remote/flow-solo.js 不存在');
  const src = fs.readFileSync(full, 'utf8');
  for (const m of src.matchAll(/require\(\s*['"]\.\/([^'"]+)['"]\s*\)/g)) {
    const dep = m[1].endsWith('.js') || m[1].endsWith('.json') ? m[1] : m[1] + '.js';
    assert.ok(files.includes(dep), `flow-solo.js 引用了 ./${dep}，但不在 deploy FILES 里`);
  }
});

// ---------------------------------------------------------------- 9. 私有路径完整差异、不泄私有路径、提前终态完整文件数
test('私有路径：完整差异检查、红线原因与改派单不泄私有路径、验收期删除仍记完整文件数', async (t) => {
  // 1a：只改 .vpsc/.env.example -> 命中 .vpsc/ 红线、原目录不动、改派、删副本
  {
    const a = await setupLoopFlow(t);
    gitRepo(a.projDir, { 'app.js': 'const x = 1;\n' }, { localAuthor: true, autocrlf: false });
    const cs = makeCodeSession({
      HOME: a.root, CONF_DIR: a.conf, NAME_RE: /^[\w-]+$/, usage: a.f.usage, getCfg: a.f.cfg,
      local: { env: { VPSC_LOCAL_CONTROL: '1' }, dirs: () => [a.projDir] }, autoBase: false,
    });
    t.after(() => cs.close());
    a.f.setCodeSolo(cs.soloApi);

    const fx = await createRealSoloFixture({ conf: a.conf, cs, origDir: a.projDir, nowMs: a.now() });
    fs.mkdirSync(path.join(fx.wt.cwd, '.vpsc'), { recursive: true });
    fs.writeFileSync(path.join(fx.wt.cwd, '.vpsc', '.env.example'), 'SECRET_HINT=1\n');

    await a.f.soloTurnEnded({ sessionId: fx.sid, turn: 1, soloTurnId: fx.turnId, status: 'completed' });
    assert.equal(fx.session.solo.state, 'escalated');
    assert.equal(fx.session.solo.reasonCode, 'redline');
    assert.match(fx.session.solo.reason, /\.vpsc\//);
    assert.doesNotMatch(fx.session.solo.reason, /\.env\.example/);
    assert.equal(fs.existsSync(path.join(a.projDir, '.vpsc', '.env.example')), false);
    assert.equal(fs.existsSync(fx.wt.root), false);
    assert.equal(a.f._t.jobs().length, 1);
  }

  // 1b：只改 .env.example 405 行 -> 超量、原目录不动、改派
  {
    const b = await setupLoopFlow(t);
    gitRepo(b.projDir, { 'app.js': 'const x = 1;\n' }, { localAuthor: true, autocrlf: false });
    const cs = makeCodeSession({
      HOME: b.root, CONF_DIR: b.conf, NAME_RE: /^[\w-]+$/, usage: b.f.usage, getCfg: b.f.cfg,
      local: { env: { VPSC_LOCAL_CONTROL: '1' }, dirs: () => [b.projDir] }, autoBase: false,
    });
    t.after(() => cs.close());
    b.f.setCodeSolo(cs.soloApi);

    const fx = await createRealSoloFixture({ conf: b.conf, cs, origDir: b.projDir, nowMs: b.now() });
    fs.writeFileSync(path.join(fx.wt.cwd, '.env.example'), Array.from({ length: 405 }, (_, i) => `K_${i}=v`).join('\n') + '\n');

    await b.f.soloTurnEnded({ sessionId: fx.sid, turn: 1, soloTurnId: fx.turnId, status: 'completed' });
    assert.equal(fx.session.solo.state, 'escalated');
    assert.equal(fx.session.solo.reasonCode, 'size');
    assert.match(fx.session.solo.reason, /405 行/);
    assert.equal(fs.existsSync(path.join(b.projDir, '.env.example')), false);
    assert.equal(b.f._t.jobs().length, 1);
  }

  // 1c：红线规则匹配 hide/.env.example，只改它 -> wait 原因与改派单要求都不得出现原始私有路径（第二版复审第 1 条）
  {
    const c = await setupLoopFlow(t);
    gitRepo(c.projDir, {
      'app.js': 'const x = 1;\n',
      '.vpsc/redlines.json': JSON.stringify({
        version: 1,
        rules: [{ id: 'secret-env', title: '敏感环境模板', paths: ['hide/**'] }],
      }),
    }, { localAuthor: true, autocrlf: false });
    const cs = makeCodeSession({
      HOME: c.root, CONF_DIR: c.conf, NAME_RE: /^[\w-]+$/, usage: c.f.usage, getCfg: c.f.cfg,
      local: { env: { VPSC_LOCAL_CONTROL: '1' }, dirs: () => [c.projDir] }, autoBase: false,
    });
    t.after(() => cs.close());
    c.f.setCodeSolo(cs.soloApi);

    const fx = await createRealSoloFixture({ conf: c.conf, cs, origDir: c.projDir, nowMs: c.now() });
    fs.mkdirSync(path.join(fx.wt.cwd, 'hide'), { recursive: true });
    fs.writeFileSync(path.join(fx.wt.cwd, 'hide', '.env.example'), 'API_KEY=demo\n');

    await c.f.soloTurnEnded({ sessionId: fx.sid, turn: 1, soloTurnId: fx.turnId, status: 'completed' });
    assert.equal(fx.session.solo.state, 'escalated');
    assert.equal(fx.session.solo.reasonCode, 'redline');
    assert.match(fx.session.solo.reason, /敏感环境模板/);
    assert.match(fx.session.solo.reason, /1 个文件/);
    assert.doesNotMatch(fx.session.solo.reason, /hide\/\.env\.example|\.env\.example/, '原因不得泄露私有路径');

    const peeked = await c.f._t.soloMod.peek({ source: 'mcp', chat: 'chat1' }, { id: fx.sid });
    assert.doesNotMatch(peeked.text, /hide\/\.env\.example|\.env\.example/, 'wait 输出不得泄露私有路径');

    const job = c.f._t.jobs().find((j) => j.id === fx.session.solo.job);
    assert.ok(job);
    assert.doesNotMatch(job.prompt, /hide\/\.env\.example|\.env\.example/, '改派单要求不得泄露私有路径');
  }

  // 1d：同时改普通文件与只需隐藏路径的文件 -> 都带回，wait 隐藏私有路径，完整文件数为 2
  {
    const d = await setupLoopFlow(t);
    gitRepo(d.projDir, { 'app.js': 'const x = 1;\n', '.codex/notes.md': 'A=1\n' }, { localAuthor: true, autocrlf: false });
    const cs = makeCodeSession({
      HOME: d.root, CONF_DIR: d.conf, NAME_RE: /^[\w-]+$/, usage: d.f.usage, getCfg: d.f.cfg,
      local: { env: { VPSC_LOCAL_CONTROL: '1' }, dirs: () => [d.projDir] }, autoBase: false,
    });
    t.after(() => cs.close());
    d.f.setCodeSolo(cs.soloApi);

    const fx = await createRealSoloFixture({ conf: d.conf, cs, origDir: d.projDir, nowMs: d.now() });
    fs.writeFileSync(path.join(fx.wt.cwd, 'app.js'), 'const x = 2;\n');
    fs.writeFileSync(path.join(fx.wt.cwd, '.codex/notes.md'), 'A=2\n');

    await d.f.soloTurnEnded({ sessionId: fx.sid, turn: 1, soloTurnId: fx.turnId, status: 'completed' });
    assert.equal(fx.session.solo.state, 'done');
    assert.equal(fs.readFileSync(path.join(d.projDir, 'app.js'), 'utf8'), 'const x = 2;\n');
    assert.equal(fs.readFileSync(path.join(d.projDir, '.codex/notes.md'), 'utf8'), 'A=2\n');
    const peeked = await d.f._t.soloMod.peek({ source: 'mcp', chat: 'chat1' }, { id: fx.sid });
    assert.match(peeked.text, /app\.js/);
    assert.doesNotMatch(peeked.text, /\.codex|notes\.md/);
    assert.equal(fx.session.solo.result.fileCount, 2);
  }

  // 1e：只新增私有文件，验收期间删除会话 -> stopped 终态用量 files 仍为 1（而非 0）
  {
    const gateDir = temp(t, 'solo-gate-1e-');
    const startedFile = path.join(gateDir, 'started');
    const waitCmd = nodeVerifyCmd(`require('fs').writeFileSync(${JSON.stringify(startedFile)}, '1'); setInterval(() => {}, 1000);`);
    const e = await setupLoopFlow(t, { verify: [waitCmd] });
    gitRepo(e.projDir, { 'app.js': 'const x = 1;\n' }, { localAuthor: true, autocrlf: false });
    const cs = makeCodeSession({
      HOME: e.root, CONF_DIR: e.conf, NAME_RE: /^[\w-]+$/, usage: e.f.usage, getCfg: e.f.cfg,
      local: { env: { VPSC_LOCAL_CONTROL: '1' }, dirs: () => [e.projDir] }, autoBase: false,
    });
    t.after(() => cs.close());
    e.f.setCodeSolo(cs.soloApi);

    const fx = await createRealSoloFixture({ conf: e.conf, cs, origDir: e.projDir, verify: waitCmd, nowMs: e.now() });
    fs.mkdirSync(path.join(fx.wt.cwd, '.codex'));
    fs.writeFileSync(path.join(fx.wt.cwd, '.codex/notes.md'), 'K=1\n');

    const checking = e.f.soloTurnEnded({ sessionId: fx.sid, turn: 1, soloTurnId: fx.turnId, status: 'completed' });
    await waitUntil(() => fs.existsSync(startedFile), 8000);
    const [cDel] = await cs.handle('/flow/code/session', 'POST', new URLSearchParams(),
      async () => ({ action: 'delete', id: fx.sid }), 'console');
    assert.equal(cDel, 200);
    await checking;
    await e.f.usage.summary(1);
    const rows = fs.readFileSync(path.join(e.conf, 'flow', 'usage.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    const row = rows.find((r) => r.kind === 'solo' && r.id === fx.sid);
    assert.ok(row);
    assert.equal(row.outcome, 'stopped');
    assert.equal(row.files, 1, '只改私有文件并在验收期删除时，终态用量文件数仍须是完整数量 1');
  }
});

test('单跳按完整清单拒绝混合风险改动和漏报 mode 的软链', async t => {
  for (const [name, reason] of [['child/.env.example', /密钥/],
    ['child/custom/file', /受保护/], ['child/.claude-dev/settings.json', /Claude/], ['.mcp.json', /MCP/],
    ['sibling.txt', null], ['child/.claude/commands/fix.md', null], ['child/custom-not/file', null]]) {
    const a = await setupLoopFlow(t);
    a.f.cfg().protectedPaths = ['child\\custom\\'];
    gitRepo(a.projDir, { 'child/main.js': 'old\n', [name]: 'before\n' }, { localAuthor: true, autocrlf: false });
    const cs = makeRealCs(t, a);
    a.f.setCodeSolo(cs.soloApi);
    const fx = await createRealSoloFixture({ conf: a.conf, cs, origDir: a.projDir, subdir: 'child', nowMs: a.now() });
    fs.writeFileSync(path.join(fx.wt.cwd, 'main.js'), 'new\n');
    fs.writeFileSync(path.join(fx.wt.root, name), 'after\n');
    await a.f.soloTurnEnded({ sessionId: fx.sid, turn: 1, soloTurnId: fx.turnId, status: 'completed' });
    if (!reason) {
      // 反例：普通文件（含子目录外、.claude 下非设置文件、名字相近的目录）照常带回
      assert.equal(fx.session.solo.state, 'done', name + '：' + fx.session.solo.reason);
      assert.equal(fs.readFileSync(path.join(a.projDir, name), 'utf8'), 'after\n');
      assert.equal(fs.readFileSync(path.join(a.projDir, 'child/main.js'), 'utf8'), 'new\n');
      continue;
    }
    assert.equal(fx.session.solo.state, 'escalated', fx.session.solo.reason);
    assert.match(fx.session.solo.reason, reason);
    assert.equal(fx.session.solo.fileCount, 2);
    assert.doesNotMatch(a.f._t.jobs()[0].prompt, /\.env\.example|settings\.json/);
    assert.equal(fs.readFileSync(path.join(a.projDir, name), 'utf8'), 'before\n');
    assert.equal(fs.readFileSync(path.join(a.projDir, 'child/main.js'), 'utf8'), 'old\n');
  }
  const root = temp(t);
  const base = 'a'.repeat(40), snap = 'b'.repeat(40);
  for (const target of ['../.git', '../.vpsc', 'ordinary.txt']) {
    const r = await flowSolo.bringBackFiles({ origGitTop: root, forkRoot: root, baseCommit: base, snapCommit: snap,
      files: [{ st: 'A', path: 'child/link' }], gitOps: {
        readBaseState: async (_, commit) => commit === base ? { kind: 'absent' } : { kind: 'symlink', target },
      } });
    assert.equal(r.ok, false, target);
    assert.equal(r.phase, 'precheck');
    assert.deepEqual(r.conflicts, ['child/link']);
    assert.equal(fs.existsSync(path.join(root, 'child')), false);
  }
});

test('单跳按节点项目和真目录查锁，验收期间新增的锁也生效，改派不丢锁', async t => {
  for (const registration of ['node', 'dir', 'during', 'other', 'broken']) {
    const a = await setupLoopFlow(t);
    gitRepo(a.projDir, { 'child/tests/a.js': 'before\n' }, { localAuthor: true, autocrlf: false });
    const confFile = path.join(a.conf, 'flow', 'locks.json');
    const repo = registration === 'dir' ? a.projDir : registration === 'other' ? 'node:local-pc/elsewhere' : 'node:local-pc/demo';
    const locks = JSON.stringify({ [repo]: ['child/tests'] });
    const verify = registration === 'during'
      ? nodeVerifyCmd("require('fs').writeFileSync(" + JSON.stringify(confFile) + ', ' + JSON.stringify(locks) + ');') : '';
    if (verify) await helloDemo(a, a.projDir, { verify: [verify] });
    else fs.writeFileSync(confFile, registration === 'broken' ? '{' : locks);
    const check = t.mock.method(a.f.nodes, 'missingLock', async () => '');
    const cs = makeRealCs(t, a);
    a.f.setCodeSolo(cs.soloApi);
    const fx = await createRealSoloFixture({ conf: a.conf, cs, origDir: a.projDir, subdir: 'child', verify, nowMs: a.now() });
    fs.writeFileSync(path.join(fx.wt.cwd, 'tests/a.js'), 'after\n');
    await a.f.soloTurnEnded({ sessionId: fx.sid, turn: 1, soloTurnId: fx.turnId, status: 'completed' });
    const solo = fx.session.solo;
    if (registration === 'broken') {
      assert.equal(solo.state, 'stuck', solo.reason);
      assert.match(solo.reason, /locks\.json/);
      assert.equal(fs.readFileSync(path.join(a.projDir, 'child/tests/a.js'), 'utf8'), 'before\n');
      assert.equal(a.f._t.jobs().length, 0);
    } else if (registration === 'other') {
      assert.equal(solo.state, 'done', solo.reason);
      assert.equal(fs.readFileSync(path.join(a.projDir, 'child/tests/a.js'), 'utf8'), 'after\n');
      assert.equal(check.mock.callCount(), 0);
    } else {
      assert.equal(solo.state, 'escalated', solo.reason);
      assert.match(solo.reason, /锁定的验收文件/);
      if (verify) assert.equal(solo.verifyResult.ok, true);
      assert.equal(fs.readFileSync(path.join(a.projDir, 'child/tests/a.js'), 'utf8'), 'before\n');
      assert.deepEqual(a.f._t.jobs()[0].lock, ['child/tests']);
      assert.deepEqual(check.mock.calls[0].arguments, ['local-pc', 'demo', ['child/tests']]);
    }
  }
});

test('Windows 执行机按大小写和路径分隔符核对锁、保护路径及改名前的文件名', async t => {
  const { f } = await setupLoopFlow(t);
  await f.nodes.handle('local-pc', '/node/hello', {
    v: 1, node: 'local-pc', version: '1', platform: 'win32', concurrency: 1, requiresApproval: true,
    executors: [{ id: 'codex' }], projects: [{ id: 'demo', label: 'demo', path: 'D:\\Project' }],
  });
  f.cfg().protectedPaths = ['Src/Restricted/'];
  const risk = (from, name = 'src/new.js') => f._t.assess({ node: 'local-pc', cwd: 'node:local-pc/demo', lock: ['Data/Score'],
    sha256: 'a'.repeat(64), verify: 'npm test', verifySource: 'auto', verifyResult: { code: 0 }, files: [{ from, path: name }] });
  assert.match(risk('data\\SCORE\\case.js').join(''), /锁定的验收文件/);
  assert.match(risk('src/RESTRICTED/file.js').join(''), /受保护/);
  assert.match(risk('x.js', 'REMOTE\\Flow.js').join(''), /受保护/);
  assert.deepEqual(risk('data/scoreboard/index.js', 'src/restricted2/a.js'), []);
});

// ---------------------------------------------------------------- 10. 开跑前失败全部回滚（快照失败、副本失败、重新定位执行程序失败、保存期间仓库被替换）
test('开跑前任何一步失败均完整回滚（删副本、删会话、清引用、放占位），绝不启动执行者', async (t) => {
  // 10a：拍不到起始快照
  {
    const a = await setupLoopFlow(t);
    gitRepo(a.projDir, { 'app.js': 'const x = 1;\n' }, { localAuthor: true, autocrlf: false });
    const marker = path.join(a.root, 'exec-ran.txt');
    const fakeCli = makeFakeClaudeCli(a.root, 'fake-claude-10a', [
      'const fs = require("fs"); const args = process.argv.slice(2);',
      'if (args.includes("--help")) { console.log("1.0.0 --permission-prompt-tool --permission-mode acceptEdits auto plan default"); process.exit(0); }',
      'if (args.includes("--version")) { console.log("1.0.0"); process.exit(0); }',
      `fs.writeFileSync(${JSON.stringify(marker)}, "RAN");`,
      'console.log(JSON.stringify({ type: "result", session_id: "sid-10a" }));',
    ]);
    const cs = makeCodeSession({
      HOME: a.root, CONF_DIR: a.conf, NAME_RE: /^[\w-]+$/, usage: a.f.usage, getCfg: a.f.cfg,
      local: { env: { VPSC_LOCAL_CONTROL: '1' }, dirs: () => [a.projDir] }, bins: { claude: fakeCli }, autoBase: false,
    });
    t.after(() => cs.close());
    a.f.setCodeSolo(cs.soloApi);

    const origTake = codeView.takeSnapshot;
    const m10a = t.mock.method(codeView, 'takeSnapshot', async (cwd, sid, tag, opts) => {
      if (tag === 't1-start') return { commit: null };
      return origTake(cwd, sid, tag, opts);
    });

    const mcp = loadBridge(a.conf, a.f.handle, { chat: 'chat1', env: { VPSC_LOCAL_CONTROL: '1' } });
    try {
      await assert.rejects(
        mcp.call('solo', { action: 'open', executor: 'claude', prompt: '修一下', cwd: a.projDir }),
        /起始快照.*dispatch/,
      );
    } finally {
      m10a.mock.restore();
    }
    assert.equal(fs.existsSync(marker), false);
    assert.equal(cs._t.sessions.size, 0);
    const forksDir = path.join(a.conf, 'flow', 'code-forks');
    assert.equal(fs.existsSync(forksDir) ? fs.readdirSync(forksDir).length : 0, 0, '失败后副本目录必须清干净');
    const sessDir = path.join(a.conf, 'flow', 'code-sessions');
    assert.equal(fs.existsSync(sessDir) ? fs.readdirSync(sessDir).length : 0, 0);
    const refs = execFileSync('git', ['for-each-ref', 'refs/vpsc/code/'],
      { cwd: a.projDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }).trim();
    assert.equal(refs, '');
  }

  // 10b：createSession 后重新定位执行程序失败（第二版复审第 10 条）-> 删副本、删会话、释占位，后续可再开
  {
    const b = await setupLoopFlow(t);
    gitRepo(b.projDir, { 'app.js': 'const x = 1;\n' }, { localAuthor: true, autocrlf: false });
    const fakeCli = makeFakeClaudeCli(b.root, 'fake-claude-10b', [
      'const args = process.argv.slice(2);',
      'if (args.includes("--help")) { console.log("--permission-prompt-tool --permission-mode acceptEdits auto plan default"); process.exit(0); }',
      'console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "sid-10b", model: "claude-sonnet-4-6" }));',
      'console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "ok" }] } }));',
      'console.log(JSON.stringify({ type: "result", session_id: "sid-10b", total_cost_usd: 0.01 }));',
    ]);
    const bins = { claude: fakeCli };
    let saveSeen = 0;
    const cs = makeCodeSession({
      HOME: b.root, CONF_DIR: b.conf, NAME_RE: /^[\w-]+$/, usage: b.f.usage, getCfg: b.f.cfg,
      local: { env: { VPSC_LOCAL_CONTROL: '1' }, dirs: () => [b.projDir] }, bins, autoBase: false,
      renameFile: (src, dest) => {
        fs.renameSync(src, dest);
        saveSeen++;
        // createSession 首次存盘完成后，让执行程序变为不可用
        if (saveSeen === 1) bins.claude = '';
      },
    });
    t.after(() => cs.close());
    b.f.setCodeSolo(cs.soloApi);
    cs.events.on('solo_turn', (ev) => b.f.soloTurnEnded(ev));

    const mcp = loadBridge(b.conf, b.f.handle, { chat: 'chat1', env: { VPSC_LOCAL_CONTROL: '1' } });
    await assert.rejects(
      mcp.call('solo', { action: 'open', executor: 'claude', prompt: '修一下', cwd: b.projDir }),
      /未找到.*CLI/,
    );
    assert.equal(cs._t.sessions.size, 0, '重新定位执行程序失败后不得留零轮次 running 单跳');
    assert.equal(cs.soloApi.hasActiveInDir(b.projDir), false, '失败后必须释放同目录占位');
    const forksDir = path.join(b.conf, 'flow', 'code-forks');
    assert.equal(fs.existsSync(forksDir) ? fs.readdirSync(forksDir).length : 0, 0, '失败后必须清理副本');
    const sessDir = path.join(b.conf, 'flow', 'code-sessions');
    assert.equal(fs.existsSync(sessDir) ? fs.readdirSync(sessDir).length : 0, 0);

    // 恢复执行程序后同目录可再开
    bins.claude = fakeCli;
    const okMsg = await mcp.call('solo', { action: 'open', executor: 'claude', prompt: '再来一次', cwd: b.projDir });
    const sid = okMsg.match(/已开单跳会话 (cs[\w-]+)/)[1];
    await waitUntil(() => !['running', 'checking'].includes(cs._t.sessions.get(sid)?.solo?.state));
    assert.equal(cs._t.sessions.get(sid).solo.state, 'done');
  }

  // 10c：最后一次启动前保存期间替换仓库使起始提交消失（第二版复审第 2 条）-> 回滚且绝不启动执行者
  {
    const c = await setupLoopFlow(t);
    gitRepo(c.projDir, { 'app.js': 'const x = 1;\n' }, { localAuthor: true, autocrlf: false });
    const repoReplacement = path.join(c.root, 'repo-replacement');
    gitRepo(repoReplacement, { 'app.js': 'const other = 9;\n' }, { localAuthor: true, autocrlf: false });
    const marker = path.join(c.root, 'exec-ran-10c.txt');
    const fakeCli = makeFakeClaudeCli(c.root, 'fake-claude-10c', [
      'const fs = require("fs"); const args = process.argv.slice(2);',
      'if (args.includes("--help")) { console.log("1.0.0 --permission-prompt-tool --permission-mode acceptEdits auto plan default"); process.exit(0); }',
      'if (args.includes("--version")) { console.log("1.0.0"); process.exit(0); }',
      `fs.writeFileSync(${JSON.stringify(marker)}, "RAN");`,
      'console.log(JSON.stringify({ type: "result", session_id: "sid-10c" }));',
    ]);
    let saveCalls = 0;
    const cs = makeCodeSession({
      HOME: c.root, CONF_DIR: c.conf, NAME_RE: /^[\w-]+$/, usage: c.f.usage, getCfg: c.f.cfg,
      local: { env: { VPSC_LOCAL_CONTROL: '1' }, dirs: () => [c.projDir, repoReplacement] }, bins: { claude: fakeCli }, autoBase: false,
      renameFile: (src, dest) => {
        fs.renameSync(src, dest);
        saveCalls++;
        if (saveCalls === 2) {
          // 轮已加入会话的启动前保存完成瞬间替换原仓库目录
          fs.renameSync(c.projDir, path.join(c.root, 'repo-old-bak'));
          fs.renameSync(repoReplacement, c.projDir);
        }
      },
    });
    t.after(() => cs.close());
    c.f.setCodeSolo(cs.soloApi);

    const mcp = loadBridge(c.conf, c.f.handle, { chat: 'chat1', env: { VPSC_LOCAL_CONTROL: '1' } });
    await assert.rejects(
      mcp.call('solo', { action: 'open', executor: 'claude', prompt: '修一下', cwd: c.projDir }),
      /原目录变了|起始快照|dispatch/,
    );
    assert.equal(fs.existsSync(marker), false, '仓库被替换后绝不启动执行者');
    assert.equal(cs._t.sessions.size, 0);
  }
});

// ---------------------------------------------------------------- 11. 同目录并发：三开只成一个、node:local-pc 互斥、运行期普通会话改别的文件互不干扰
test('同目录并发：三开只成一个、node:local-pc 互斥；单跳在副本里做时普通会话改同目录别的文件互不干扰且均保留', async (t) => {
  assert.equal(flowSolo.normDirKey('C:\\Repo\\Sub\\', 'win32'), flowSolo.normDirKey('c:/repo/sub', 'win32'));

  // 11a：同时三个 open（含软链）只能成一个
  {
    const a = await setupLoopFlow(t);
    gitRepo(a.projDir, { 'app.js': 'const x = 1;\n' }, { localAuthor: true, autocrlf: false });
    const fake = makeFakeCode();
    const origOpen = fake.api.open;
    let releaseOpen;
    fake.api.open = async (body) => {
      await new Promise((r) => { releaseOpen = r; });
      return origOpen(body);
    };
    a.f.setCodeSolo(fake.api);
    const mcp = loadBridge(a.conf, a.f.handle, { chat: 'chat1', env: { VPSC_LOCAL_CONTROL: '1' } });
    const linkDir = path.join(a.root, 'repo-link');
    fs.symlinkSync(a.projDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');

    const settledP = Promise.allSettled([
      mcp.call('solo', { action: 'open', executor: 'claude', prompt: '并发 1', cwd: a.projDir }),
      mcp.call('solo', { action: 'open', executor: 'claude', prompt: '并发 2', cwd: a.projDir }),
      mcp.call('solo', { action: 'open', executor: 'claude', prompt: '并发 3', cwd: linkDir }),
    ]);
    await waitUntil(() => Boolean(releaseOpen), 5000);
    releaseOpen();
    const results = await settledP;
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
    assert.equal(results.filter((r) => r.status === 'rejected').length, 2);
    assert.equal(fake.sessions.size, 1);
  }

  // 11b：本机节点会话（node:local-pc）在同一目录正在回复时，单跳 open 被拒
  {
    const b = await setupLoopFlow(t);
    gitRepo(b.projDir, { 'app.js': 'const x = 1;\n' }, { localAuthor: true, autocrlf: false });
    const cs = makeCodeSession({
      HOME: b.root, CONF_DIR: b.conf, NAME_RE: /^[\w-]+$/, usage: b.f.usage, getCfg: b.f.cfg, nodes: b.f.nodes,
      local: { env: { VPSC_LOCAL_CONTROL: '1' }, dirs: () => [b.projDir] }, autoBase: false,
    });
    t.after(() => cs.close());
    b.f.setCodeSolo(cs.soloApi);

    cs._t.sessions.set('cs-local-node-busy', {
      id: 'cs-local-node-busy', env: 'node:local-pc', node: 'local-pc', project: 'demo', subdir: '',
      cwd: b.projDir, running: true, status: 'running', turns: [{ n: 1, status: 'running', startedAt: b.now() }], msgs: [], queue: [],
    });
    assert.equal(cs.soloApi.hasActiveInDir(b.projDir), true);
    const mcp = loadBridge(b.conf, b.f.handle, { chat: 'chat1', env: { VPSC_LOCAL_CONTROL: '1' } });
    await assert.rejects(
      mcp.call('solo', { action: 'open', executor: 'claude', prompt: '小改动', cwd: b.projDir }),
      /同一个目录已经有会话正在回复.*dispatch/,
    );
  }

  // 11c：第三版新行为——单跳在副本里改 app.js，期间普通会话在原目录改 other.js，两者互不干扰、app.js 正常带回且 other.js 保留用户改动
  {
    const gateDir = temp(t, 'solo-gate-11c-');
    const startedFile = path.join(gateDir, 'started');
    const goFile = path.join(gateDir, 'go');
    const waitCmd = nodeVerifyCmd(`
      const fs = require('fs');
      fs.writeFileSync(${JSON.stringify(startedFile)}, '1');
      const iv = setInterval(() => { if (fs.existsSync(${JSON.stringify(goFile)})) { clearInterval(iv); process.exit(0); } }, 30);
    `);
    const c = await setupLoopFlow(t, { verify: [waitCmd] });
    gitRepo(c.projDir, { 'app.js': 'const v = 1;\n', 'other.js': 'const o = 1;\n' }, { localAuthor: true, autocrlf: false });
    const fakeCli = makeFakeClaudeCli(c.root, 'fake-claude-11c', [
      'const fs = require("fs"); const path = require("path"); const args = process.argv.slice(2);',
      'if (args.includes("--help")) { console.log("--permission-prompt-tool --permission-mode acceptEdits auto plan default"); process.exit(0); }',
      'const stdinText = fs.readFileSync(0, "utf8");',
      'const allText = args.join(" ") + " " + stdinText;',
      'console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "sid-11c", model: "claude-sonnet-4-6" }));',
      'if (allText.includes("单跳改app")) fs.writeFileSync(path.join(process.cwd(), "app.js"), "const v = 2;\\n");',
      'if (allText.includes("普通改other")) fs.writeFileSync(path.join(process.cwd(), "other.js"), "const o = 999;\\n");',
      'console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "完成" }] } }));',
      'console.log(JSON.stringify({ type: "result", session_id: "sid-11c", total_cost_usd: 0.01 }));',
    ]);
    const cs = makeCodeSession({
      HOME: c.root, CONF_DIR: c.conf, NAME_RE: /^[\w-]+$/, usage: c.f.usage, getCfg: c.f.cfg,
      local: { env: { VPSC_LOCAL_CONTROL: '1' }, dirs: () => [c.projDir] }, bins: { claude: fakeCli }, autoBase: false,
    });
    t.after(() => cs.close());
    c.f.setCodeSolo(cs.soloApi);
    cs.events.on('solo_turn', (ev) => c.f.soloTurnEnded(ev));

    const mcp = loadBridge(c.conf, c.f.handle, { chat: 'chat1', env: { VPSC_LOCAL_CONTROL: '1' } });
    const openMsg = await mcp.call('solo', { action: 'open', executor: 'claude', prompt: '单跳改app', cwd: c.projDir, verify: waitCmd });
    const sid = openMsg.match(/已开单跳会话 (cs[\w-]+)/)[1];
    const soloSess = cs._t.sessions.get(sid);

    await waitUntil(() => fs.existsSync(startedFile), 8000);
    // 期间用户在普通会话改原目录的 other.js
    const [cOther, bOther] = await cs.handle('/flow/code/session', 'POST', new URLSearchParams(),
      async () => ({ action: 'send', executor: 'claude', cwd: c.projDir, text: '普通改other' }), 'console');
    assert.equal(cOther, 200, bOther.error);
    await waitUntil(() => !cs._t.sessions.get(bOther.id).running);
    assert.equal(fs.readFileSync(path.join(c.projDir, 'other.js'), 'utf8'), 'const o = 999;\n');

    fs.writeFileSync(goFile, '1');
    await waitUntil(() => !['running', 'checking'].includes(soloSess.solo.state));
    await c.f._t.soloMod.whenIdle(sid);

    assert.equal(soloSess.solo.state, 'done', '改不同文件互不干扰，应正常带回');
    assert.equal(fs.readFileSync(path.join(c.projDir, 'app.js'), 'utf8'), 'const v = 2;\n');
    assert.equal(fs.readFileSync(path.join(c.projDir, 'other.js'), 'utf8'), 'const o = 999;\n', '普通会话的改动必须完好保留');
  }
});

// ---------------------------------------------------------------- 12. 目录与项目身份核对（项目改指、子目录换软链、git-common-dir 查不到）
test('目录与项目身份核对：项目登记改指、子目录换软链或 git-common-dir 查不到时停为 stuck/conflict，不带回不改派', async (t) => {
  // 12a：验收期间节点把项目改指新目录 -> stuck/conflict，不带回旧目录也不派往新目录
  {
    const gateDir = temp(t, 'solo-gate-12a-');
    const startedFile = path.join(gateDir, 'started');
    const goFile = path.join(gateDir, 'go');
    const waitCmd = nodeVerifyCmd(`
      const fs = require('fs');
      fs.writeFileSync(${JSON.stringify(startedFile)}, '1');
      const iv = setInterval(() => { if (fs.existsSync(${JSON.stringify(goFile)})) { clearInterval(iv); process.exit(0); } }, 30);
    `);
    const a = await setupLoopFlow(t, { verify: [waitCmd] });
    const repoNew = path.join(a.root, 'repo-new');
    gitRepo(a.projDir, { 'app.js': 'const v = 1;\n' }, { localAuthor: true, autocrlf: false });
    gitRepo(repoNew, { 'app.js': 'const n = 1;\n' }, { localAuthor: true, autocrlf: false });
    const cs = makeCodeSession({
      HOME: a.root, CONF_DIR: a.conf, NAME_RE: /^[\w-]+$/, usage: a.f.usage, getCfg: a.f.cfg,
      local: { env: { VPSC_LOCAL_CONTROL: '1' }, dirs: () => [a.projDir, repoNew] }, autoBase: false,
    });
    t.after(() => cs.close());
    a.f.setCodeSolo(cs.soloApi);

    const fx = await createRealSoloFixture({ conf: a.conf, cs, origDir: a.projDir, verify: waitCmd, nowMs: a.now() });
    fs.writeFileSync(path.join(fx.wt.cwd, 'app.js'), 'const v = 2;\n');

    const checking = a.f.soloTurnEnded({ sessionId: fx.sid, turn: 1, soloTurnId: fx.turnId, status: 'completed' });
    await waitUntil(() => fs.existsSync(startedFile), 8000);
    await a.f.nodes.handle('local-pc', '/node/hello', {
      v: 1, node: 'local-pc', version: '1.0', platform: process.platform, concurrency: 2,
      requiresApproval: true, verifyChecks: true, executors: [{ id: 'claude' }, { id: 'codex' }],
      projects: [{ id: 'demo', path: repoNew, label: '新仓库', verify: [waitCmd] }],
    });
    fs.writeFileSync(goFile, '1');
    await checking;

    assert.equal(fx.session.solo.state, 'stuck');
    assert.equal(fx.session.solo.reasonCode, 'conflict');
    assert.equal(fx.session.solo.reason, flowSolo.DIR_CHANGED_REASON);
    assert.equal(fs.readFileSync(path.join(a.projDir, 'app.js'), 'utf8'), 'const v = 1;\n');
    assert.equal(fs.readFileSync(path.join(repoNew, 'app.js'), 'utf8'), 'const n = 1;\n');
    assert.equal(fs.existsSync(fx.wt.root), true, 'stuck 时副本留着');
    assert.equal(a.f._t.jobs().length, 0);
  }

  // 12b：子目录被替换成指向其他目录的软链 -> stuck/conflict
  {
    const gateDir = temp(t, 'solo-gate-12b-');
    const startedFile = path.join(gateDir, 'started');
    const goFile = path.join(gateDir, 'go');
    const waitCmd = nodeVerifyCmd(`
      const fs = require('fs');
      fs.writeFileSync(${JSON.stringify(startedFile)}, '1');
      const iv = setInterval(() => { if (fs.existsSync(${JSON.stringify(goFile)})) { clearInterval(iv); process.exit(0); } }, 30);
    `);
    const b = await setupLoopFlow(t, { verify: [waitCmd] });
    gitRepo(b.projDir, { 'child/a.js': 'const a = 1;\n', 'other/b.js': 'const b = 1;\n' }, { localAuthor: true, autocrlf: false });
    const childDir = path.join(b.projDir, 'child');
    const otherDir = path.join(b.projDir, 'other');
    const cs = makeCodeSession({
      HOME: b.root, CONF_DIR: b.conf, NAME_RE: /^[\w-]+$/, usage: b.f.usage, getCfg: b.f.cfg,
      local: { env: { VPSC_LOCAL_CONTROL: '1' }, dirs: () => [b.projDir] }, autoBase: false,
    });
    t.after(() => cs.close());
    b.f.setCodeSolo(cs.soloApi);

    const fx = await createRealSoloFixture({ conf: b.conf, cs, origDir: b.projDir, subdir: 'child', verify: waitCmd, nowMs: b.now() });
    fs.writeFileSync(path.join(fx.wt.cwd, 'a.js'), 'const a = 2;\n');

    const checking = b.f.soloTurnEnded({ sessionId: fx.sid, turn: 1, soloTurnId: fx.turnId, status: 'completed' });
    await waitUntil(() => fs.existsSync(startedFile), 8000);
    fs.renameSync(childDir, path.join(b.root, 'child-bak'));
    fs.symlinkSync(otherDir, childDir, process.platform === 'win32' ? 'junction' : 'dir');
    fs.writeFileSync(goFile, '1');
    await checking;

    assert.equal(fx.session.solo.state, 'stuck');
    assert.equal(fx.session.solo.reasonCode, 'conflict');
    assert.equal(fx.session.solo.reason, flowSolo.DIR_CHANGED_REASON);
    assert.equal(b.f._t.jobs().length, 0);
  }

  // 12c：git-common-dir 查不到时按对不上处理（第二版复审第 4 条）
  {
    const c = await setupLoopFlow(t);
    gitRepo(c.projDir, { 'app.js': 'const v = 1;\n' }, { localAuthor: true, autocrlf: false });
    const fake = makeFakeCode();
    let inspectCalls = 0;
    const solo = flowSolo.makeSolo({
      HOME: c.root, now: c.now,
      normCode: (b) => ({ executor: b.executor, prompt: b.prompt, node: 'local-pc', project: 'demo', subdir: '', cwd: 'node:local-pc/demo', permMode: 'auto', model: '', effort: '' }),
      resolveProject: () => ({ id: 'demo', path: c.projDir }),
      canVerify: async () => ({ ok: true }),
      runVerify: async () => ({ ok: true, code: 0 }),
      createJob: async () => ({ id: 'j-bad' }),
      usage: { record: async () => {} },
      getCode: () => fake.api,
      gitOps: {
        inspect: async (dir) => {
          inspectCalls++;
          const real = await codeView.resolveGitRoot(dir);
          // 开跑时正常返回，带回核对时 gitCommonDir 查不到
          if (inspectCalls >= 2) return { ...real, gitCommonDir: '' };
          return real;
        },
        hasCommit: async () => true,
        forkPatch: async () => ({ patch: Buffer.alloc(0), files: [{ path: 'app.js', add: 1, del: 1, bin: false }] }),
        snapshotFork: async () => ({ commit: 'c'.repeat(40), files: [{ st: 'M', path: 'app.js', add: 1, del: 1, bin: false }] }),
        lsTreeBlobs: async () => new Map(),
        readBaseState: async () => ({ kind: 'file', exec: false, buf: Buffer.from('const v = 1;\n') }),
      },
    });
    const opened = await solo.open({ source: 'mcp', chat: 'c1' }, { executor: 'claude', prompt: '改一下', cwd: c.projDir });
    const s = fake.sessions.get(opened.id);
    s.running = false;
    s.turns[0] = { n: 1, soloTurnId: s.solo.turnId, status: 'completed', startCommit: 'a'.repeat(40), endCommit: 'b'.repeat(40), changedSource: 'snapshot', changedFiles: [] };
    await solo.onTurnEnded({ sessionId: s.id, turn: 1, soloTurnId: s.solo.turnId, status: 'completed' });
    assert.equal(s.solo.state, 'stuck');
    assert.equal(s.solo.reasonCode, 'conflict');
    assert.equal(s.solo.reason, flowSolo.DIR_CHANGED_REASON);
  }
});

// ---------------------------------------------------------------- 13. 用户接管竞态（可控异步权限探测 + 成功路径最后身份核对期间插话）
test('用户接管：可控异步权限探测期间验收结束不带回不改派；成功路径带回前用户发消息也记 stuck/busy', async (t) => {
  // 13a：可控等待/放行的异步 ensurePermProbed 注入（第二版复审第 18 条，绝不用 Atomics.wait）
  {
    const gateDir = temp(t, 'solo-gate-13a-');
    const startedFile = path.join(gateDir, 'started');
    const goFile = path.join(gateDir, 'go');
    const waitCmd = nodeVerifyCmd(`
      const fs = require('fs');
      fs.writeFileSync(${JSON.stringify(startedFile)}, '1');
      const iv = setInterval(() => { if (fs.existsSync(${JSON.stringify(goFile)})) { clearInterval(iv); process.exit(1); } }, 30);
    `);
    const a = await setupLoopFlow(t, { verify: [waitCmd] });
    gitRepo(a.projDir, { 'app.js': 'const v = 1;\n' }, { localAuthor: true, autocrlf: false });
    const fakeCli = makeFakeClaudeCli(a.root, 'fake-claude-13a', [
      'const args = process.argv.slice(2);',
      'if (args.includes("--help")) { console.log("--permission-prompt-tool --permission-mode acceptEdits auto plan default"); process.exit(0); }',
      'console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "sid-13a", model: "claude-sonnet-4-6" }));',
      'console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "收到接管" }] } }));',
      'console.log(JSON.stringify({ type: "result", session_id: "sid-13a", total_cost_usd: 0.01 }));',
    ]);
    let enteredPerm = false;
    let releasePerm;
    const cs = makeCodeSession({
      HOME: a.root, CONF_DIR: a.conf, NAME_RE: /^[\w-]+$/, usage: a.f.usage, getCfg: a.f.cfg,
      local: { env: { VPSC_LOCAL_CONTROL: '1' }, dirs: () => [a.projDir] }, bins: { claude: fakeCli }, autoBase: false,
      ensurePermProbed: async () => {
        enteredPerm = true;
        await new Promise((r) => { releasePerm = r; });
      },
    });
    t.after(() => cs.close());
    a.f.setCodeSolo(cs.soloApi);

    const fx = await createRealSoloFixture({ conf: a.conf, cs, origDir: a.projDir, executor: 'claude', verify: waitCmd, nowMs: a.now() });
    fs.writeFileSync(path.join(fx.wt.cwd, 'app.js'), 'const v = 2;\n');

    const checking = a.f.soloTurnEnded({ sessionId: fx.sid, turn: 1, soloTurnId: fx.turnId, status: 'completed' });
    await waitUntil(() => fs.existsSync(startedFile), 8000);

    // 用户发送进入异步 ensurePermProbed 暂停，但同步已记 userActivity = true
    const sendPromise = cs.handle('/flow/code/session', 'POST', new URLSearchParams(),
      async () => ({ action: 'send', id: fx.sid, text: '我来接管' }), 'console');
    await waitUntil(() => enteredPerm, 5000);
    assert.equal(fx.session.solo.userActivity, true, 'send 入口必须在第一个 await 之前同步记 userActivity');

    // 趁用户 send 真正挂在异步权限探测上，放行验收失败
    fs.writeFileSync(goFile, '1');
    await checking;

    // 放行权限探测，让用户消息在副本里正常跑完
    releasePerm();
    const [cSend] = await sendPromise;
    assert.equal(cSend, 200);
    await waitUntil(() => !fx.session.running);

    assert.equal(fx.session.solo.state, 'stuck');
    assert.equal(fx.session.solo.reasonCode, 'busy');
    assert.equal(fx.session.solo.reason, flowSolo.USER_TAKEOVER_REASON);
    assert.equal(fs.readFileSync(path.join(a.projDir, 'app.js'), 'utf8'), 'const v = 1;\n');
    assert.equal(fs.readFileSync(path.join(fx.wt.cwd, 'app.js'), 'utf8'), 'const v = 2;\n');
    assert.equal(a.f._t.jobs().length, 0);
  }

  // 13b：成功路径停在带回前落盘时用户发消息（第二版复审第 5 条）-> 必须记 stuck/busy，绝不记 done 也不带回
  {
    const b = await setupLoopFlow(t);
    gitRepo(b.projDir, { 'app.js': 'const v = 1;\n' }, { localAuthor: true, autocrlf: false });
    const cs = makeCodeSession({
      HOME: b.root, CONF_DIR: b.conf, NAME_RE: /^[\w-]+$/, usage: b.f.usage, getCfg: b.f.cfg,
      local: { env: { VPSC_LOCAL_CONTROL: '1' }, dirs: () => [b.projDir] }, autoBase: false,
    });
    t.after(() => cs.close());

    let inBringSave = false;
    let releaseBringSave;
    b.f.setCodeSolo({
      ...cs.soloApi,
      save: async (s, keys) => {
        if (s.solo?.stage === 'bringing' && !inBringSave) {
          inBringSave = true;
          await new Promise((r) => { releaseBringSave = r; });
        }
        return cs.soloApi.save(s, keys);
      },
    });
    const fx = await createRealSoloFixture({ conf: b.conf, cs, origDir: b.projDir, nowMs: b.now() });
    fs.writeFileSync(path.join(fx.wt.cwd, 'app.js'), 'const v = 2;\n');

    const checking = b.f.soloTurnEnded({ sessionId: fx.sid, turn: 1, soloTurnId: fx.turnId, status: 'completed' });
    await waitUntil(() => inBringSave, 5000);
    fx.session.solo.userActivity = true;
    releaseBringSave();
    await checking;

    assert.equal(fx.session.solo.state, 'stuck');
    assert.equal(fx.session.solo.reasonCode, 'busy');
    assert.equal(fs.readFileSync(path.join(b.projDir, 'app.js'), 'utf8'), 'const v = 1;\n', '用户接管后绝不带回原目录');
    assert.equal(fs.existsSync(fx.wt.root), true, '副本留着');
  }
});

// ---------------------------------------------------------------- 14. 分阶段落盘、终态防旧盘覆盖、用量去重、四种重启阶段全测
test('落盘与重启：存盘失败不回填旧态、终态用量跨重启只记一条；四种阶段（running/checking/bringing/dispatching）重启恢复全测', async (t) => {
  // 14a：首次保存 checking 持续失败 -> 内存变 stuck，打开会话详情（loadSessionByIdAsync）不得回填成 running，目录不再被占
  {
    const a = await setupLoopFlow(t);
    gitRepo(a.projDir, { 'app.js': 'const v = 1;\n' }, { localAuthor: true, autocrlf: false });
    const cs = makeCodeSession({
      HOME: a.root, CONF_DIR: a.conf, NAME_RE: /^[\w-]+$/, usage: a.f.usage, getCfg: a.f.cfg,
      local: { env: { VPSC_LOCAL_CONTROL: '1' }, dirs: () => [a.projDir] }, autoBase: false,
    });
    t.after(() => cs.close());

    const fx = await createRealSoloFixture({ conf: a.conf, cs, origDir: a.projDir, nowMs: a.now() });
    // 模拟磁盘上还是 running: true, solo.state: 'running'
    const diskPath = path.join(a.conf, 'flow', 'code-sessions', fx.sid + '.json');
    const diskObj = JSON.parse(fs.readFileSync(diskPath, 'utf8'));
    diskObj.running = true;
    diskObj.status = 'running';
    diskObj.solo.state = 'running';
    fs.writeFileSync(diskPath, JSON.stringify(diskObj));

    let saveAttempts = 0;
    let createCalls = 0;
    const solo = flowSolo.makeSolo({
      HOME: a.root, now: a.now, saveRetryMs: [5, 10],
      normCode: () => ({}),
      resolveProject: () => ({ id: 'demo', path: a.projDir }),
      canVerify: async () => ({ ok: true }),
      runVerify: async () => ({ ok: true, code: 0 }),
      createJob: async () => { createCalls++; return { id: 'j-never' }; },
      usage: a.f.usage,
      usageFile: path.join(a.conf, 'flow', 'usage.jsonl'),
      getCode: () => ({ ...cs.soloApi, save: async () => { saveAttempts++; throw new Error('EACCES 模拟只读'); } }),
    });

    await solo.onTurnEnded({ sessionId: fx.sid, turn: 1, soloTurnId: fx.turnId, status: 'completed' });
    assert.equal(fx.session.solo.state, 'stuck');
    assert.equal(cs.soloApi.hasActiveInDir(a.projDir), false);
    // 恢复第二版断言：重试 2 次共 3 次、零派单、只记一条 stuck 用量
    assert.equal(saveAttempts, 3, '应重试 2 次共 3 次尝试');
    assert.equal(createCalls, 0);
    await a.f.usage.summary(1);
    const rows14a = fs.readFileSync(path.join(a.conf, 'flow', 'usage.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
      .filter((r) => r.kind === 'solo' && r.id === fx.sid);
    assert.equal(rows14a.length, 1);
    assert.equal(rows14a[0].outcome, 'stuck');
    // 原因里不拼系统异常原文
    assert.doesNotMatch(fx.session.solo.reason, /模拟只读/);

    // 打开会话详情（触发 loadSessionByIdAsync 读盘）-> 绝不许被磁盘旧内容回填成 running！
    const [cDetail, bDetail] = await cs.handle('/flow/code/session', 'GET', new URLSearchParams({ id: fx.sid }), null, 'console');
    assert.equal(cDetail, 200);
    assert.equal(bDetail.solo.state, 'stuck');
    assert.equal(fx.session.solo.state, 'stuck');
    assert.equal(fx.session.running, false);
    assert.equal(cs.soloApi.hasActiveInDir(a.projDir), false);
  }

  // 14b：派单成功后终态写盘失败 -> 打开详情不回退成 checking；重启认回单号且终态用量仍只有 1 条
  {
    const b = await setupLoopFlow(t);
    gitRepo(b.projDir, { 'app.js': 'const v = 1;\n' }, { localAuthor: true, autocrlf: false });
    const cs = makeCodeSession({
      HOME: b.root, CONF_DIR: b.conf, NAME_RE: /^[\w-]+$/, usage: b.f.usage, getCfg: b.f.cfg,
      local: { env: { VPSC_LOCAL_CONTROL: '1' }, dirs: () => [b.projDir] }, autoBase: false,
    });
    t.after(() => cs.close());

    let failFinalSave = false;
    let saveCalls = 0;
    b.f.setCodeSolo({
      ...cs.soloApi,
      save: async (s, keys) => {
        saveCalls++;
        if (failFinalSave && s.solo?.state === 'escalated') throw new Error('模拟磁盘只读');
        return cs.soloApi.save(s, keys);
      },
    });
    const fx = await createRealSoloFixture({ conf: b.conf, cs, origDir: b.projDir, turnStatus: 'failed', nowMs: b.now() });
    fs.writeFileSync(path.join(fx.wt.cwd, 'app.js'), 'const v = 2;\n');
    failFinalSave = true;
    await b.f.soloTurnEnded({ sessionId: fx.sid, turn: 1, soloTurnId: fx.turnId, status: 'failed' });

    const createdJob = b.f._t.jobs().find((j) => j.soloFrom === fx.sid);
    assert.ok(createdJob);
    assert.equal(fx.session.solo.state, 'stuck');
    assert.equal(fx.session.solo.job, createdJob.id);
    // 恢复第二版断言：分步存盘 + 终态失败重试多次；磁盘确实停在 checking / dispatching
    assert.ok(saveCalls >= 4, '应先分步存盘并在终态失败时重试多次');
    const diskBeforeReboot = JSON.parse(fs.readFileSync(path.join(b.conf, 'flow', 'code-sessions', fx.sid + '.json'), 'utf8'));
    assert.equal(diskBeforeReboot.solo.state, 'checking');
    assert.equal(diskBeforeReboot.solo.stage, 'dispatching');

    // 打开详情不得回退成 checking
    const [cDet, bDet] = await cs.handle('/flow/code/session', 'GET', new URLSearchParams({ id: fx.sid }), null, 'console');
    assert.equal(cDet, 200);
    assert.equal(bDet.solo.state, 'stuck');

    // 模拟重启：新 flow + 新 codeSession
    const f2 = flow({ HOME: b.root, CONF_DIR: b.conf, edition: 'loop', localControl: true }, { noTimers: true, offlineExecutors: true, now: b.now });
    t.after(() => f2._t.saveNow());
    const cs2 = makeCodeSession({
      HOME: b.root, CONF_DIR: b.conf, NAME_RE: /^[\w-]+$/, usage: f2.usage, getCfg: f2.cfg,
      local: { env: { VPSC_LOCAL_CONTROL: '1' }, dirs: () => [b.projDir] }, autoBase: false,
    });
    t.after(() => cs2.close());
    f2.setCodeSolo(cs2.soloApi);
    await waitUntil(() => cs2._t.sessions.get(fx.sid)?.solo?.state === 'escalated', 5000);
    assert.equal(cs2._t.sessions.get(fx.sid).solo.job, createdJob.id);
    assert.equal(cs2._t.sessions.get(fx.sid).solo.reasonCode, 'failed');
    // 第 14 条：认回改派单并存好终态后，副本被清掉
    assert.equal(await waitUntil(() => !fs.existsSync(fx.wt.root), 5000), true, '重启认回改派单后应清掉副本');

    await f2.usage.summary(1);
    const rows = fs.readFileSync(path.join(b.conf, 'flow', 'usage.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    const soloRows = rows.filter((r) => r.kind === 'solo' && r.id === fx.sid);
    assert.equal(soloRows.length, 1, '终态用量按会话号只记一条，重启绝不可多记');
  }

  // 14c：重启时四种阶段全测（running / checking / bringing / dispatching：0张、1张正常、1张已取消、2张）
  {
    const c = await setupLoopFlow(t);
    gitRepo(c.projDir, { 'a.js': 'a1\n', 'b.js': 'b1\n', 'c.js': 'c1\n' }, { localAuthor: true, autocrlf: false });
    const csSeed = makeCodeSession({
      HOME: c.root, CONF_DIR: c.conf, NAME_RE: /^[\w-]+$/, usage: c.f.usage, getCfg: c.f.cfg,
      local: { env: { VPSC_LOCAL_CONTROL: '1' }, dirs: () => [c.projDir] }, autoBase: false,
    });
    t.after(() => csSeed.close());

    // 1) running
    const fRun = await createRealSoloFixture({ conf: c.conf, cs: csSeed, origDir: c.projDir, sid: 'cs-rb-running', nowMs: c.now() });
    fRun.session.running = true;
    fRun.session.status = 'running';
    fRun.session.solo.state = 'running';
    await csSeed.soloApi.save(fRun.session, ['running', 'status', 'solo', 'upd']);

    // 2) checking
    const fChk = await createRealSoloFixture({ conf: c.conf, cs: csSeed, origDir: c.projDir, sid: 'cs-rb-checking', nowMs: c.now() });
    fChk.session.solo.state = 'checking';
    fChk.session.solo.stage = 'checking';
    await csSeed.soloApi.save(fChk.session);

    // 3) bringing：3 个文件里 a.js 已带回、b.js 没带回、c.js 对不上
    const fBrg = await createRealSoloFixture({ conf: c.conf, cs: csSeed, origDir: c.projDir, sid: 'cs-rb-bringing', nowMs: c.now() });
    fs.writeFileSync(path.join(fBrg.wt.cwd, 'a.js'), 'a2\n');
    fs.writeFileSync(path.join(fBrg.wt.cwd, 'b.js'), 'b2\n');
    fs.writeFileSync(path.join(fBrg.wt.cwd, 'c.js'), 'c2\n');
    // 原目录状态：a.js=a2(已带回)，b.js=b1(没带回)，c.js=c-weird(对不上)
    fs.writeFileSync(path.join(c.projDir, 'a.js'), 'a2\n');
    fs.writeFileSync(path.join(c.projDir, 'c.js'), 'c-weird\n');
    fBrg.session.solo.state = 'checking';
    fBrg.session.solo.stage = 'bringing';
    fBrg.session.solo.bringFiles = ['a.js', 'b.js', 'c.js'];
    await csSeed.soloApi.save(fBrg.session);

    // 4a) dispatching - 0 张关联单
    const fDisp0 = await createRealSoloFixture({ conf: c.conf, cs: csSeed, origDir: c.projDir, sid: 'cs-rb-disp-0', nowMs: c.now() });
    fDisp0.session.solo.state = 'checking';
    fDisp0.session.solo.stage = 'dispatching';
    fDisp0.session.solo.job = 'j-ghost-missing';
    await csSeed.soloApi.save(fDisp0.session);

    // 4b) dispatching - 恰好 1 张已取消的关联单
    const fDispCan = await createRealSoloFixture({ conf: c.conf, cs: csSeed, origDir: c.projDir, sid: 'cs-rb-disp-can', nowMs: c.now() });
    fDispCan.session.solo.state = 'checking';
    fDispCan.session.solo.stage = 'dispatching';
    fDispCan.session.solo.failReason = '验收没过';
    fDispCan.session.solo.failCode = 'verify';
    await csSeed.soloApi.save(fDispCan.session);

    // 4c) dispatching - 2 张关联单（无法唯一确认）
    const fDisp2 = await createRealSoloFixture({ conf: c.conf, cs: csSeed, origDir: c.projDir, sid: 'cs-rb-disp-2', nowMs: c.now() });
    fDisp2.session.solo.state = 'checking';
    fDisp2.session.solo.stage = 'dispatching';
    await csSeed.soloApi.save(fDisp2.session);

    // 往 jobs 里写入 1 张已取消单（对应 cs-rb-disp-can）和 2 张单（对应 cs-rb-disp-2）
    const jCan = await c.f._t.create({
      executor: 'codex', node: 'local-pc', project: 'demo', cwd: 'node:local-pc/demo',
      mode: 'read', from: 'claude', chat: 'chat1', prompt: '取消测试',
    }, { soloFrom: 'cs-rb-disp-can' });
    jCan.status = 'cancelled';
    await c.f._t.create({
      executor: 'codex', node: 'local-pc', project: 'demo', cwd: 'node:local-pc/demo',
      mode: 'read', from: 'claude', chat: 'chat1', prompt: '重复单 1',
    }, { soloFrom: 'cs-rb-disp-2' });
    await c.f._t.create({
      executor: 'codex', node: 'local-pc', project: 'demo', cwd: 'node:local-pc/demo',
      mode: 'read', from: 'claude', chat: 'chat1', prompt: '重复单 2',
    }, { soloFrom: 'cs-rb-disp-2' });
    c.f._t.saveNow();

    // 重启控制面
    const fBoot = flow({ HOME: c.root, CONF_DIR: c.conf, edition: 'loop', localControl: true }, { noTimers: true, offlineExecutors: true, now: c.now });
    t.after(() => fBoot._t.saveNow());
    const csBoot = makeCodeSession({
      HOME: c.root, CONF_DIR: c.conf, NAME_RE: /^[\w-]+$/, usage: fBoot.usage, getCfg: fBoot.cfg,
      local: { env: { VPSC_LOCAL_CONTROL: '1' }, dirs: () => [c.projDir] }, autoBase: false,
    });
    t.after(() => csBoot.close());
    fBoot.setCodeSolo(csBoot.soloApi);

    await waitUntil(() => ['cs-rb-running', 'cs-rb-checking', 'cs-rb-bringing', 'cs-rb-disp-0', 'cs-rb-disp-can', 'cs-rb-disp-2']
      .every((id) => csBoot._t.sessions.get(id)?.solo?.usageRecorded), 5000);

    // 断言 running & checking
    for (const id of ['cs-rb-running', 'cs-rb-checking']) {
      const s = csBoot._t.sessions.get(id);
      assert.equal(s.solo.state, 'stuck', id);
      assert.equal(s.solo.reasonCode, 'restart', id);
      assert.equal(s.solo.reason, '控制面重启，改动留在副本里，没有带回', id);
    }

    // 断言 bringing
    const sBrg = csBoot._t.sessions.get('cs-rb-bringing');
    assert.equal(sBrg.solo.state, 'stuck');
    assert.equal(sBrg.solo.reasonCode, 'restart');
    assert.match(sBrg.solo.reason, /已带回 1 个、没带回 1 个、对不上 1 个/);
    assert.equal(fs.readFileSync(path.join(c.projDir, 'b.js'), 'utf8'), 'b1\n', '重启绝不自动带回');

    // 断言 dispatching - 0 张（含不存在的旧单号）
    const sD0 = csBoot._t.sessions.get('cs-rb-disp-0');
    assert.equal(sD0.solo.state, 'stuck');
    assert.equal(sD0.solo.reasonCode, 'restart');

    // 断言 dispatching - 恰好 1 张已取消 -> escalated 但文案如实写已取消，不叫主控继续等
    const sDCan = csBoot._t.sessions.get('cs-rb-disp-can');
    assert.equal(sDCan.solo.state, 'escalated');
    assert.equal(sDCan.solo.job, jCan.id);
    assert.equal(sDCan.solo.jobCancelled, true);
    assert.match(sDCan.solo.reason, /改派单已被取消/);
    const peekCan = await fBoot._t.soloMod.peek({ source: 'mcp', chat: 'chat1' }, { id: 'cs-rb-disp-can' });
    assert.match(peekCan.text, /改派单 .* 已被取消/);
    assert.doesNotMatch(peekCan.text, /接着用 wait 等它/);

    // 断言 dispatching - 2 张 -> stuck/restart
    const sD2 = csBoot._t.sessions.get('cs-rb-disp-2');
    assert.equal(sD2.solo.state, 'stuck');
    assert.equal(sD2.solo.reasonCode, 'restart');
    assert.equal(fBoot._t.jobs().length, 3, '重启绝不自动补派单');

    // 恢复第二版断言：重启产生的终态用量每个会话恰好一条；卡住的 outcome=stuck 且没有 job，认回的带单号
    await fBoot.usage.summary(1);
    const bootRows = fs.readFileSync(path.join(c.conf, 'flow', 'usage.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
      .filter((r) => r.kind === 'solo');
    for (const id of ['cs-rb-running', 'cs-rb-checking', 'cs-rb-bringing', 'cs-rb-disp-0', 'cs-rb-disp-2']) {
      const mine = bootRows.filter((r) => r.id === id);
      assert.equal(mine.length, 1, id);
      assert.equal(mine[0].outcome, 'stuck', id);
      assert.equal(mine[0].reason, 'restart', id);
      assert.equal('job' in mine[0], false, id);
    }
    const canRows = bootRows.filter((r) => r.id === 'cs-rb-disp-can');
    assert.equal(canRows.length, 1);
    assert.equal(canRows[0].outcome, 'escalated');
    assert.equal(canRows[0].job, jCan.id);
    // 第 14 条：认回改派单（哪怕已取消）后副本清掉；卡住的会话副本留着
    assert.equal(await waitUntil(() => !fs.existsSync(fDispCan.wt.root), 5000), true, '认回改派单后应清掉副本');
    assert.equal(fs.existsSync(fDisp2.wt.root), true, '无法唯一认回时副本留着');
  }
});

// ---------------------------------------------------------------- 15. 删除：检查中删除、带回中删除 409、删盘失败一致、自动精简跳过
test('删除：检查中删除中止验收并记 stopped；带回中删除回 409；删盘失败内存与磁盘一致；自动精简跳过单跳', async (t) => {
  // 15a：检查中删除 -> 中止副本里的验收进程、删副本、记 1 条 stopped 用量、不带回不派单
  {
    const gateDir = temp(t, 'solo-gate-15a-');
    const startedFile = path.join(gateDir, 'started');
    const pidFile = path.join(gateDir, 'pid');
    const waitCmd = nodeVerifyCmd(`
      const fs = require('fs');
      fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
      fs.writeFileSync(${JSON.stringify(startedFile)}, '1');
      setInterval(() => {}, 1000);
    `);
    const a = await setupLoopFlow(t, { verify: [waitCmd] });
    gitRepo(a.projDir, { 'app.js': 'const v = 1;\n' }, { localAuthor: true, autocrlf: false });
    const cs = makeCodeSession({
      HOME: a.root, CONF_DIR: a.conf, NAME_RE: /^[\w-]+$/, usage: a.f.usage, getCfg: a.f.cfg,
      local: { env: { VPSC_LOCAL_CONTROL: '1' }, dirs: () => [a.projDir] }, autoBase: false,
    });
    t.after(() => cs.close());
    a.f.setCodeSolo(cs.soloApi);

    const fx = await createRealSoloFixture({ conf: a.conf, cs, origDir: a.projDir, verify: waitCmd, nowMs: a.now() });
    fs.writeFileSync(path.join(fx.wt.cwd, 'app.js'), 'const v = 2;\n');

    const checking = a.f.soloTurnEnded({ sessionId: fx.sid, turn: 1, soloTurnId: fx.turnId, status: 'completed' });
    await waitUntil(() => fs.existsSync(startedFile), 8000);
    const verifyPid = Number(fs.readFileSync(pidFile, 'utf8').trim());

    const [cDel] = await cs.handle('/flow/code/session', 'POST', new URLSearchParams(),
      async () => ({ action: 'delete', id: fx.sid }), 'console');
    assert.equal(cDel, 200);
    await checking;

    // 验收子进程已被中止
    const dead = await waitUntil(() => {
      try { process.kill(verifyPid, 0); return false; } catch { return true; }
    }, 3000);
    assert.equal(dead, true, '副本里的验收进程必须被中止');
    assert.equal(cs._t.sessions.has(fx.sid), false);
    assert.equal(fs.existsSync(path.join(a.conf, 'flow', 'code-sessions', fx.sid + '.json')), false);
    assert.equal(fs.existsSync(fx.wt.root), false, '删会话应清掉副本');
    assert.equal(fs.readFileSync(path.join(a.projDir, 'app.js'), 'utf8'), 'const v = 1;\n');
    assert.equal(a.f._t.jobs().length, 0);

    await a.f.usage.summary(1);
    const rows = fs.readFileSync(path.join(a.conf, 'flow', 'usage.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    const soloRows = rows.filter((r) => r.kind === 'solo' && r.id === fx.sid);
    assert.equal(soloRows.length, 1);
    assert.equal(soloRows[0].outcome, 'stopped');
    assert.equal('reason' in soloRows[0], false);
  }

  // 15b：带回进行中删除回 409「正在把改动带回原目录，几秒后再删」
  {
    let pausedBring = false;
    let releaseBring;
    const baseFs = flowSolo.makeDefaultFsOps();
    const customFs = {
      ...baseFs,
      rename: async (src, dest) => {
        if (!pausedBring) {
          pausedBring = true;
          await new Promise((r) => { releaseBring = r; });
        }
        return baseFs.rename(src, dest);
      },
    };
    const b = await setupLoopFlow(t, { soloFsOps: customFs });
    gitRepo(b.projDir, { 'app.js': 'const v = 1;\n' }, { localAuthor: true, autocrlf: false });
    const cs = makeCodeSession({
      HOME: b.root, CONF_DIR: b.conf, NAME_RE: /^[\w-]+$/, usage: b.f.usage, getCfg: b.f.cfg,
      local: { env: { VPSC_LOCAL_CONTROL: '1' }, dirs: () => [b.projDir] }, autoBase: false,
    });
    t.after(() => cs.close());
    b.f.setCodeSolo(cs.soloApi);

    const fx = await createRealSoloFixture({ conf: b.conf, cs, origDir: b.projDir, nowMs: b.now() });
    fs.writeFileSync(path.join(fx.wt.cwd, 'app.js'), 'const v = 2;\n');

    const checking = b.f.soloTurnEnded({ sessionId: fx.sid, turn: 1, soloTurnId: fx.turnId, status: 'completed' });
    await waitUntil(() => pausedBring, 5000);

    const [cDel, bDel] = await cs.handle('/flow/code/session', 'POST', new URLSearchParams(),
      async () => ({ action: 'delete', id: fx.sid }), 'console');
    assert.equal(cDel, 409);
    assert.equal(bDel.error, '正在把改动带回原目录，几秒后再删');

    releaseBring();
    await checking;
    assert.equal(fx.session.solo.state, 'done');
    assert.equal(fs.readFileSync(path.join(b.projDir, 'app.js'), 'utf8'), 'const v = 2;\n');
  }

  // 15c：删会话文件失败（EBUSY）时内存和磁盘状态一致，不记 stopped，不删一半冒出孤立 checking
  {
    const gateDir = temp(t, 'solo-gate-15c-');
    const startedFile = path.join(gateDir, 'started');
    const goFile = path.join(gateDir, 'go');
    const waitCmd = nodeVerifyCmd(`
      const fs = require('fs');
      fs.writeFileSync(${JSON.stringify(startedFile)}, '1');
      const iv = setInterval(() => { if (fs.existsSync(${JSON.stringify(goFile)})) { clearInterval(iv); process.exit(0); } }, 30);
    `);
    const c = await setupLoopFlow(t, { verify: [waitCmd] });
    gitRepo(c.projDir, { 'app.js': 'const v = 1;\n' }, { localAuthor: true, autocrlf: false });
    const cs = makeCodeSession({
      HOME: c.root, CONF_DIR: c.conf, NAME_RE: /^[\w-]+$/, usage: c.f.usage, getCfg: c.f.cfg,
      local: { env: { VPSC_LOCAL_CONTROL: '1' }, dirs: () => [c.projDir] }, autoBase: false,
      removeFile: async () => { throw Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' }); },
    });
    t.after(() => cs.close());
    c.f.setCodeSolo(cs.soloApi);

    const fx = await createRealSoloFixture({ conf: c.conf, cs, origDir: c.projDir, verify: waitCmd, nowMs: c.now() });
    fs.writeFileSync(path.join(fx.wt.cwd, 'app.js'), 'const v = 2;\n');

    const checking = c.f.soloTurnEnded({ sessionId: fx.sid, turn: 1, soloTurnId: fx.turnId, status: 'completed' });
    await waitUntil(() => fs.existsSync(startedFile), 8000);

    const [cDel] = await cs.handle('/flow/code/session', 'POST', new URLSearchParams(),
      async () => ({ action: 'delete', id: fx.sid }), 'console');
    assert.ok(cDel >= 400, '删盘失败应报错');
    assert.equal(cs._t.sessions.has(fx.sid), true, '删盘失败后内存必须保留会话');
    assert.equal(fx.session.solo._deleted, undefined);
    assert.equal(fs.existsSync(path.join(c.conf, 'flow', 'code-sessions', fx.sid + '.json')), true);

    // 放行验收 -> 原本正在跑的 checking 正常走完到 done，无重复/错误 stopped 用量
    fs.writeFileSync(goFile, '1');
    await checking;
    assert.equal(fx.session.solo.state, 'done');
    assert.equal(fs.readFileSync(path.join(c.projDir, 'app.js'), 'utf8'), 'const v = 2;\n');

    await c.f.usage.summary(1);
    const rows = fs.readFileSync(path.join(c.conf, 'flow', 'usage.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    const soloRows = rows.filter((r) => r.kind === 'solo' && r.id === fx.sid);
    assert.equal(soloRows.length, 1);
    assert.equal(soloRows[0].outcome, 'done');
  }

  // 15d：自动精简跳过 running / checking 的单跳会话
  {
    const d = await setupLoopFlow(t);
    gitRepo(d.projDir, { 'app.js': '1\n' }, { localAuthor: true, autocrlf: false });
    const cs = makeCodeSession({
      HOME: d.root, CONF_DIR: d.conf, NAME_RE: /^[\w-]+$/, usage: d.f.usage, getCfg: d.f.cfg,
      local: { env: { VPSC_LOCAL_CONTROL: '1' }, dirs: () => [d.projDir] }, autoBase: false,
    });
    t.after(() => cs.close());

    const soloRun = { id: 'cs-solo-keep-run', env: 'local', cwd: d.projDir, running: false, lane: 'solo', solo: { state: 'running', turnId: 'st-k1' }, upd: 1, msgs: [], turns: [], queue: [] };
    const soloChk = { id: 'cs-solo-keep-chk', env: 'local', cwd: d.projDir, running: false, lane: 'solo', solo: { state: 'checking', turnId: 'st-k2' }, upd: 2, msgs: [], turns: [], queue: [] };
    cs._t.sessions.set(soloRun.id, soloRun);
    cs._t.sessions.set(soloChk.id, soloChk);
    for (let i = 0; i < 205; i++) {
      const id = 'cs-old-' + String(i).padStart(4, '0');
      cs._t.sessions.set(id, { id, env: 'local', cwd: d.projDir, running: false, upd: 100 + i, msgs: [], turns: [], queue: [] });
    }
    cs._t.pruneOldSessions('cs-keep-none');
    assert.equal(cs._t.sessions.has(soloRun.id), true);
    assert.equal(cs._t.sessions.has(soloChk.id), true);
  }
});

// ---------------------------------------------------------------- 16. 第三版核心带回测试（哨兵、4 类冲突+带回按钮、相同上下文两段、写第二文件失败回滚）
test('第三版独立副本与带回：全程不碰原目录哨兵、四类冲突零写入且可点带回原目录、相同上下文两段逐字节相等、写第二个文件失败回滚第一个文件', async (t) => {
  // 16a：端到端全过 + 哨兵文件校验（执行者全程没碰原目录，直到带回那一刻才写入）
  {
    const a = await setupLoopFlow(t);
    const sentinelOrig = 'SENTINEL-ORIG-BYTES-0123456789\n';
    gitRepo(a.projDir, {
      'app.js': 'const v = 1;\n',
      'old.js': 'remove me\n',
      'sentinel.txt': sentinelOrig,
    }, { localAuthor: true, autocrlf: false });
    // 验收命令在副本里断言：副本 app.js 已是 v=2，同时原目录 app.js 仍是 v=1、sentinel.txt 逐字节不变！
    const verifyScript = path.join(a.root, 'verify-16a.js');
    fs.writeFileSync(verifyScript, [
      'const fs = require("fs");',
      'const path = require("path");',
      'if (fs.readFileSync(path.join(process.cwd(), "app.js"), "utf8") !== "const v = 2;\\n") process.exit(2);',
      `if (fs.readFileSync(${JSON.stringify(path.join(a.projDir, 'app.js'))}, "utf8") !== "const v = 1;\\n") process.exit(3);`,
      `if (fs.readFileSync(${JSON.stringify(path.join(a.projDir, 'sentinel.txt'))}, "utf8") !== ${JSON.stringify(sentinelOrig)}) process.exit(4);`,
      'process.exit(0);',
    ].join('\n'));
    const verifyCmd = `"${process.execPath}" "${verifyScript}"`;
    await a.f.nodes.handle('local-pc', '/node/hello', {
      v: 1, node: 'local-pc', version: '1.0', platform: process.platform, concurrency: 2,
      requiresApproval: true, verifyChecks: true, executors: [{ id: 'claude' }],
      projects: [{ id: 'demo', path: a.projDir, label: '演示仓库', verify: [verifyCmd] }],
    });
    const fakeCli = makeFakeClaudeCli(a.root, 'fake-claude-16a', [
      'const fs = require("fs"); const path = require("path"); const args = process.argv.slice(2);',
      'if (args.includes("--help")) { console.log("--permission-prompt-tool --permission-mode acceptEdits auto plan default"); process.exit(0); }',
      // 执行期间断言 process.cwd() 不是原目录且原目录哨兵 untouched
      `if (fs.realpathSync(process.cwd()) === fs.realpathSync(${JSON.stringify(a.projDir)})) process.exit(9);`,
      'fs.writeFileSync(path.join(process.cwd(), "app.js"), "const v = 2;\\n");',
      'fs.writeFileSync(path.join(process.cwd(), "new.js"), "export const n = 1;\\n");',
      'fs.unlinkSync(path.join(process.cwd(), "old.js"));',
      'console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "sid-16a", model: "claude-sonnet-4-6" }));',
      'console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "全部改好" }] } }));',
      'console.log(JSON.stringify({ type: "result", session_id: "sid-16a", total_cost_usd: 0.01 }));',
    ]);
    const cs = makeCodeSession({
      HOME: a.root, CONF_DIR: a.conf, NAME_RE: /^[\w-]+$/, usage: a.f.usage, getCfg: a.f.cfg,
      local: { env: { VPSC_LOCAL_CONTROL: '1' }, dirs: () => [a.projDir] }, bins: { claude: fakeCli }, autoBase: false,
    });
    t.after(() => cs.close());
    a.f.setCodeSolo(cs.soloApi);
    cs.events.on('solo_turn', (ev) => a.f.soloTurnEnded(ev));

    const mcp = loadBridge(a.conf, a.f.handle, { chat: 'chat1', env: { VPSC_LOCAL_CONTROL: '1' } });
    const openMsg = await mcp.call('solo', { action: 'open', executor: 'claude', prompt: '改 app、加 new、删 old', cwd: a.projDir, verify: verifyCmd });
    const sid = openMsg.match(/已开单跳会话 (cs[\w-]+)/)[1];
    const s = cs._t.sessions.get(sid);
    const forkRoot = s.solo.origin.forkRoot;

    await waitUntil(() => !['running', 'checking'].includes(s.solo.state));
    await a.f._t.soloMod.whenIdle(sid);

    assert.equal(s.solo.state, 'done');
    assert.equal(fs.readFileSync(path.join(a.projDir, 'app.js'), 'utf8'), 'const v = 2;\n');
    assert.equal(fs.readFileSync(path.join(a.projDir, 'new.js'), 'utf8'), 'export const n = 1;\n');
    assert.equal(fs.existsSync(path.join(a.projDir, 'old.js')), false);
    assert.equal(fs.readFileSync(path.join(a.projDir, 'sentinel.txt'), 'utf8'), sentinelOrig);
    assert.equal(fs.existsSync(forkRoot), false, 'done 后副本应被删');
  }

  // 16b：带回时 4 类冲突（内容、可执行位、新建同名文件、删除）-> 一个都不写、stuck/conflict、副本留着；内容非重叠冲突之后点「带回原目录」可走通
  {
    // (i) 内容冲突（改不同行），同时另一个文件 untouched.js 也没被写入；之后点 Code 页「带回原目录」可走通
    const b1 = await setupLoopFlow(t);
    const origLines = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`).join('\n') + '\n';
    gitRepo(b1.projDir, { 'multi.js': origLines, 'second.js': 's1\n' }, { localAuthor: true, autocrlf: false });
    const cs1 = makeCodeSession({
      HOME: b1.root, CONF_DIR: b1.conf, NAME_RE: /^[\w-]+$/, usage: b1.f.usage, getCfg: b1.f.cfg,
      local: { env: { VPSC_LOCAL_CONTROL: '1' }, dirs: () => [b1.projDir] }, autoBase: false,
    });
    t.after(() => cs1.close());
    b1.f.setCodeSolo(cs1.soloApi);

    const fx1 = await createRealSoloFixture({ conf: b1.conf, cs: cs1, origDir: b1.projDir, nowMs: b1.now() });
    // 副本改第 12 行与 second.js
    const copyLines = origLines.replace('line 12', 'line 12 from solo');
    fs.writeFileSync(path.join(fx1.wt.cwd, 'multi.js'), copyLines);
    fs.writeFileSync(path.join(fx1.wt.cwd, 'second.js'), 's2\n');
    // 外部在原目录改了第 1 行
    const extLines = origLines.replace('line 1\n', 'line 1 from user\n');
    fs.writeFileSync(path.join(b1.projDir, 'multi.js'), extLines);

    await b1.f.soloTurnEnded({ sessionId: fx1.sid, turn: 1, soloTurnId: fx1.turnId, status: 'completed' });
    assert.equal(fx1.session.solo.state, 'stuck');
    assert.equal(fx1.session.solo.reasonCode, 'conflict');
    assert.match(fx1.session.solo.reason, /原目录里这几个文件开跑后被别处改过：multi\.js（共 1 个），改动留在副本里，可以在 Code 页点『带回原目录』或交给任务单/);
    assert.equal(fs.readFileSync(path.join(b1.projDir, 'multi.js'), 'utf8'), extLines, '冲突文件不动');
    assert.equal(fs.readFileSync(path.join(b1.projDir, 'second.js'), 'utf8'), 's1\n', '任一冲突则一个都不写');
    assert.equal(fs.existsSync(fx1.wt.root), true, '副本必须留着');
    // 恢复第二版断言：真实用量只记一条 stuck / conflict，且没有改派单
    await b1.f.usage.summary(1);
    const rows1 = fs.readFileSync(path.join(b1.conf, 'flow', 'usage.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
      .filter((r) => r.kind === 'solo' && r.id === fx1.sid);
    assert.equal(rows1.length, 1);
    assert.equal(rows1[0].outcome, 'stuck');
    assert.equal(rows1[0].reason, 'conflict');
    assert.equal('job' in rows1[0], false);
    assert.equal(b1.f._t.jobs().length, 0);

    // 之后在 Code 页点现有的「带回原目录」按钮 -> 走通！
    const [cBring, bBring] = await cs1.handle('/flow/code/session', 'POST', new URLSearchParams(),
      async () => ({ action: 'bring-back', id: fx1.sid }), 'console');
    assert.equal(cBring, 200, bBring.error);
    assert.equal(bBring.ok, true);
    const merged = fs.readFileSync(path.join(b1.projDir, 'multi.js'), 'utf8');
    assert.ok(merged.includes('line 1 from user'));
    assert.ok(merged.includes('line 12 from solo'));
    assert.equal(fs.readFileSync(path.join(b1.projDir, 'second.js'), 'utf8'), 's2\n');

    // (ii) 可执行位冲突（仅 POSIX，Windows 无 POSIX 执行位）
    if (process.platform !== 'win32') {
      const b2 = await setupLoopFlow(t);
      gitRepo(b2.projDir, { 'run-cli': '#!/bin/sh\necho 1\n', 'b.js': '1\n' }, { localAuthor: true, autocrlf: false });
      const cs2 = makeCodeSession({
        HOME: b2.root, CONF_DIR: b2.conf, NAME_RE: /^[\w-]+$/, usage: b2.f.usage, getCfg: b2.f.cfg,
        local: { env: { VPSC_LOCAL_CONTROL: '1' }, dirs: () => [b2.projDir] }, autoBase: false,
      });
      t.after(() => cs2.close());
      b2.f.setCodeSolo(cs2.soloApi);

      const fx2 = await createRealSoloFixture({ conf: b2.conf, cs: cs2, origDir: b2.projDir, nowMs: b2.now() });
      fs.writeFileSync(path.join(fx2.wt.cwd, 'run-cli'), '#!/bin/sh\necho 2\n');
      fs.writeFileSync(path.join(fx2.wt.cwd, 'b.js'), '2\n');
      // 外部仅改了原目录 run-cli 的可执行位（内容丝毫未变）
      fs.chmodSync(path.join(b2.projDir, 'run-cli'), 0o755);

      await b2.f.soloTurnEnded({ sessionId: fx2.sid, turn: 1, soloTurnId: fx2.turnId, status: 'completed' });
      assert.equal(fx2.session.solo.state, 'stuck');
      assert.equal(fx2.session.solo.reasonCode, 'conflict');
      assert.match(fx2.session.solo.reason, /run-cli/);
      assert.equal(fs.readFileSync(path.join(b2.projDir, 'b.js'), 'utf8'), '1\n');
    }

    // (iii) 原目录新建了同名文件
    {
      const b3 = await setupLoopFlow(t);
      gitRepo(b3.projDir, { 'b.js': '1\n' }, { localAuthor: true, autocrlf: false });
      const cs3 = makeCodeSession({
        HOME: b3.root, CONF_DIR: b3.conf, NAME_RE: /^[\w-]+$/, usage: b3.f.usage, getCfg: b3.f.cfg,
        local: { env: { VPSC_LOCAL_CONTROL: '1' }, dirs: () => [b3.projDir] }, autoBase: false,
      });
      t.after(() => cs3.close());
      b3.f.setCodeSolo(cs3.soloApi);

      const fx3 = await createRealSoloFixture({ conf: b3.conf, cs: cs3, origDir: b3.projDir, nowMs: b3.now() });
      fs.writeFileSync(path.join(fx3.wt.cwd, 'created.js'), 'from solo\n');
      fs.writeFileSync(path.join(fx3.wt.cwd, 'b.js'), '2\n');
      fs.writeFileSync(path.join(b3.projDir, 'created.js'), 'from user\n');

      await b3.f.soloTurnEnded({ sessionId: fx3.sid, turn: 1, soloTurnId: fx3.turnId, status: 'completed' });
      assert.equal(fx3.session.solo.state, 'stuck');
      assert.equal(fx3.session.solo.reasonCode, 'conflict');
      assert.match(fx3.session.solo.reason, /created\.js/);
      assert.equal(fs.readFileSync(path.join(b3.projDir, 'created.js'), 'utf8'), 'from user\n');
      assert.equal(fs.readFileSync(path.join(b3.projDir, 'b.js'), 'utf8'), '1\n');
    }

    // (iv) 原目录里文件被别处删掉
    {
      const b4 = await setupLoopFlow(t);
      gitRepo(b4.projDir, { 'a.js': '1\n', 'b.js': '1\n' }, { localAuthor: true, autocrlf: false });
      const cs4 = makeCodeSession({
        HOME: b4.root, CONF_DIR: b4.conf, NAME_RE: /^[\w-]+$/, usage: b4.f.usage, getCfg: b4.f.cfg,
        local: { env: { VPSC_LOCAL_CONTROL: '1' }, dirs: () => [b4.projDir] }, autoBase: false,
      });
      t.after(() => cs4.close());
      b4.f.setCodeSolo(cs4.soloApi);

      const fx4 = await createRealSoloFixture({ conf: b4.conf, cs: cs4, origDir: b4.projDir, nowMs: b4.now() });
      fs.writeFileSync(path.join(fx4.wt.cwd, 'a.js'), '2\n');
      fs.writeFileSync(path.join(fx4.wt.cwd, 'b.js'), '2\n');
      fs.unlinkSync(path.join(b4.projDir, 'a.js'));

      await b4.f.soloTurnEnded({ sessionId: fx4.sid, turn: 1, soloTurnId: fx4.turnId, status: 'completed' });
      assert.equal(fx4.session.solo.state, 'stuck');
      assert.equal(fx4.session.solo.reasonCode, 'conflict');
      assert.match(fx4.session.solo.reason, /a\.js/);
      assert.equal(fs.existsSync(path.join(b4.projDir, 'a.js')), false);
      assert.equal(fs.readFileSync(path.join(b4.projDir, 'b.js'), 'utf8'), '1\n');
    }
  }

  // 16c：上下文逐字节相同的几段（S1 预审第 1 条）-> 不用 git apply，带回结果逐字节等于副本
  // 三段完全一样（连函数名都一样，git 上下文分不出是哪一段），只改第三段
  {
    const c = await setupLoopFlow(t);
    const block = [
      'export const handler = () => {',
      '  const value = 1;',
      '  const label = "same";',
      '  return { value, label };',
      '};',
      '',
    ].join('\n');
    const dupContent = block + '\n' + block + '\n' + block;
    const changedBlock = block.replace('const value = 1;', 'const value = 2;');
    assert.equal(dupContent.split(block).length - 1, 3, '三段上下文必须逐字节相同');
    gitRepo(c.projDir, { 'dup.js': dupContent }, { localAuthor: true, autocrlf: false });
    const cs = makeCodeSession({
      HOME: c.root, CONF_DIR: c.conf, NAME_RE: /^[\w-]+$/, usage: c.f.usage, getCfg: c.f.cfg,
      local: { env: { VPSC_LOCAL_CONTROL: '1' }, dirs: () => [c.projDir] }, autoBase: false,
    });
    t.after(() => cs.close());
    c.f.setCodeSolo(cs.soloApi);

    const fx = await createRealSoloFixture({ conf: c.conf, cs, origDir: c.projDir, nowMs: c.now() });
    const expected = block + '\n' + block + '\n' + changedBlock;
    assert.notEqual(expected, dupContent);
    fs.writeFileSync(path.join(fx.wt.cwd, 'dup.js'), expected);

    await c.f.soloTurnEnded({ sessionId: fx.sid, turn: 1, soloTurnId: fx.turnId, status: 'completed' });
    assert.equal(fx.session.solo.state, 'done');
    assert.equal(Buffer.compare(fs.readFileSync(path.join(c.projDir, 'dup.js')), Buffer.from(expected)), 0);
    // 前两段一字没动，改的确实是第三段
    const after = fs.readFileSync(path.join(c.projDir, 'dup.js'), 'utf8');
    assert.equal(after.indexOf('const value = 2;'), after.lastIndexOf('const value = 2;'));
    assert.ok(after.indexOf('const value = 2;') > after.lastIndexOf('const value = 1;'));
  }

  // 16d：带回写到第二个文件失败 -> 第一个文件回到 base，stuck/conflict 原因写清，副本留着
  {
    const baseFs = flowSolo.makeDefaultFsOps();
    let renameCount = 0;
    const failSecondFs = {
      ...baseFs,
      rename: async (src, dest) => {
        renameCount++;
        if (renameCount === 2) {
          throw Object.assign(new Error('EBUSY: resource busy on second file'), { code: 'EBUSY' });
        }
        return baseFs.rename(src, dest);
      },
    };
    const d = await setupLoopFlow(t, { soloFsOps: failSecondFs });
    gitRepo(d.projDir, { 'f1.js': 'const f1 = 1;\n', 'f2.js': 'const f2 = 1;\n' }, { localAuthor: true, autocrlf: false });
    const cs = makeCodeSession({
      HOME: d.root, CONF_DIR: d.conf, NAME_RE: /^[\w-]+$/, usage: d.f.usage, getCfg: d.f.cfg,
      local: { env: { VPSC_LOCAL_CONTROL: '1' }, dirs: () => [d.projDir] }, autoBase: false,
    });
    t.after(() => cs.close());
    d.f.setCodeSolo(cs.soloApi);

    const fx = await createRealSoloFixture({ conf: d.conf, cs, origDir: d.projDir, nowMs: d.now() });
    fs.writeFileSync(path.join(fx.wt.cwd, 'f1.js'), 'const f1 = 2;\n');
    fs.writeFileSync(path.join(fx.wt.cwd, 'f2.js'), 'const f2 = 2;\n');

    await d.f.soloTurnEnded({ sessionId: fx.sid, turn: 1, soloTurnId: fx.turnId, status: 'completed' });
    assert.equal(fx.session.solo.state, 'stuck');
    assert.equal(fx.session.solo.reasonCode, 'conflict');
    assert.match(fx.session.solo.reason, /f2\.js/);
    assert.match(fx.session.solo.reason, /已写回原样：f1\.js/);
    assert.match(fx.session.solo.reason, /未写回：无/);
    // 第三版复审第 1 条剩余：原因里只写类别和错误码，不拼系统异常原文
    assert.match(fx.session.solo.reason, /EBUSY/);
    assert.doesNotMatch(fx.session.solo.reason, /resource busy/);
    assert.equal(fs.readFileSync(path.join(d.projDir, 'f1.js'), 'utf8'), 'const f1 = 1;\n', '第一个文件必须回滚到 base');
    assert.equal(fs.readFileSync(path.join(d.projDir, 'f2.js'), 'utf8'), 'const f2 = 1;\n');
    assert.equal(fs.existsSync(fx.wt.root), true, '失败后副本留着');
  }
});

// ---------------------------------------------------------------- 17. 一次性 turnId：无 turnId 不算单跳、回退截掉第 1 轮后用户新第 1 轮不算单跳、分叉清掉单跳字段
test('一次性 turnId：无 turnId 不算单跳；回退截掉原第 1 轮后用户新发第 1 轮不泄进 wait；分叉清掉 lane/chat/solo', async (t) => {
  // 没有 turnId 的会话一律不算单跳（删掉第二版复审第 9 条的兼容分支）
  const legacySess = { lane: 'solo', chat: 'c1', solo: { state: 'done', turn: 1 }, turns: [{ n: 1 }] };
  assert.equal(flowSolo.isSoloSession(legacySess), false);
  assert.equal(flowSolo.isSoloTargetTurn(legacySess, { n: 1 }), false);
  assert.equal(flowSolo.findSoloTurn(legacySess), null);

  const a = await setupLoopFlow(t);
  gitRepo(a.projDir, { 'app.js': 'const v = 1;\n' }, { localAuthor: true, autocrlf: false });
  const fakeCli = makeFakeClaudeCli(a.root, 'fake-claude-17', [
    'const fs = require("fs"); const path = require("path"); const args = process.argv.slice(2);',
    'if (args.includes("--help")) { console.log("--permission-prompt-tool --permission-mode acceptEdits auto plan default"); process.exit(0); }',
    'if (args.includes("--version") || args.includes("--no-session-persistence")) { console.log(JSON.stringify({ type: "system", subtype: "init", tools: [] })); process.exit(0); }',
    'const stdinText = fs.readFileSync(0, "utf8");',
    'const allText = args.join(" ") + " " + stdinText;',
    'const isUser = allText.includes("用户新发消息");',
    'const isSolo = allText.includes("原单跳任务");',
    'console.log(JSON.stringify({ type: "system", subtype: "init", session_id: isUser ? "sid-user-new" : "sid-solo-orig", model: "claude-sonnet-4-6" }));',
    'if (isUser) fs.writeFileSync(path.join(process.cwd(), "user-private.js"), "secret\\n");',
    'else if (isSolo) fs.writeFileSync(path.join(process.cwd(), "app.js"), "const v = 2;\\n");',
    'console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: isUser ? "用户私聊机密回复" : "单跳原始回复" }] } }));',
    'console.log(JSON.stringify({ type: "result", session_id: isUser ? "sid-user-new" : "sid-solo-orig", total_cost_usd: 0.01 }));',
  ]);
  const cs = makeCodeSession({
    HOME: a.root, CONF_DIR: a.conf, NAME_RE: /^[\w-]+$/, usage: a.f.usage, getCfg: a.f.cfg,
    local: { env: { VPSC_LOCAL_CONTROL: '1' }, dirs: () => [a.projDir] }, bins: { claude: fakeCli }, autoBase: false,
  });
  t.after(() => cs.close());
  a.f.setCodeSolo(cs.soloApi);
  cs.events.on('solo_turn', (ev) => a.f.soloTurnEnded(ev));

  const mcp = loadBridge(a.conf, a.f.handle, { chat: 'chat1', env: { VPSC_LOCAL_CONTROL: '1' } });
  const openMsg = await mcp.call('solo', { action: 'open', executor: 'claude', prompt: '原单跳任务', cwd: a.projDir });
  const sid = openMsg.match(/已开单跳会话 (cs[\w-]+)/)[1];
  const s = cs._t.sessions.get(sid);
  await waitUntil(() => !['running', 'checking'].includes(s.solo.state));
  await a.f._t.soloMod.whenIdle(sid);
  assert.equal(s.solo.state, 'done');
  assert.ok(s.solo.turnId);

  const [cFork, forked] = await cs.handle('/flow/code/session', 'POST', new URLSearchParams(),
    async () => ({ action: 'fork', id: sid, turn: 1 }), 'console');
  assert.equal(cFork, 200, forked.error);
  const forkSess = cs._t.sessions.get(forked.id);
  assert.equal(forkSess.lane, undefined);
  assert.equal(forkSess.chat, undefined);
  assert.equal(forkSess.solo, undefined);
  assert.equal(forkSess.turns[0].soloTurnId, undefined);
  assert.equal(forkSess.msgs.some((m) => m.soloTurnId !== undefined), false);

  const [cRew, bRew] = await cs.handle('/flow/code/revert', 'POST', new URLSearchParams(),
    async () => ({ action: 'rewind', id: sid, turn: 1, revertFiles: true }), 'console');
  assert.equal(cRew, 200, bRew.error);
  assert.equal(s.turns.length, 0);
  assert.equal(s.solo.state, 'done');

  const [cUser, bUser] = await cs.handle('/flow/code/session', 'POST', new URLSearchParams(),
    async () => ({ action: 'send', id: sid, text: '用户新发消息' }), 'console');
  assert.equal(cUser, 200, bUser.error);
  await waitUntil(() => !s.running);
  assert.equal(s.turns[0].n, 1);
  assert.equal(s.turns[0].soloTurnId, undefined);

  const waitText = await mcp.call('solo', { action: 'wait', id: sid, seconds: 0 });
  assert.match(waitText, /^做成了/);
  assert.match(waitText, /单跳原始回复/);
  assert.match(waitText, /app\.js/);
  assert.doesNotMatch(waitText, /用户私聊机密回复/);
  assert.doesNotMatch(waitText, /user-private\.js/);

  const rows = fs.readFileSync(path.join(a.conf, 'flow', 'usage.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  const codeRows = rows.filter((r) => r.kind === 'code' && r.id === sid);
  assert.equal(codeRows.length, 2);
  assert.equal(codeRows[0].lane, 'solo');
  assert.equal(codeRows[0].chat, 'chat1');
  assert.equal(codeRows[1].lane, undefined);
  assert.equal(codeRows[1].chat, undefined);
});

// ---------------------------------------------------------------- 18. 选账号期间停止（含无可用账号仍按 stopped）+ 启动前存盘失败彻底回滚（含删副本）
test('开跑前停止与失败：选账号期间停止（含返回无可用账号）按 stopped 结算；轮加入后存盘失败彻底回滚含副本', async (t) => {
  // 18a：选账号期间停止，随后选择器返回无可用账号（第二版复审第 10 条）-> 仍按 stopped 结算并写 stopped 用量
  {
    const a = await setupLoopFlow(t);
    gitRepo(a.projDir, { 'app.js': 'const v = 1;\n' }, { localAuthor: true, autocrlf: false });
    const fakeCli = makeFakeClaudeCli(a.root, 'fake-claude-18a', [
      'const args = process.argv.slice(2);',
      'if (args.includes("--help")) { console.log("--permission-prompt-tool --permission-mode acceptEdits auto plan default"); process.exit(0); }',
      'console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "sid-18a", model: "claude-sonnet-4-6" }));',
      'console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "ok" }] } }));',
      'console.log(JSON.stringify({ type: "result", session_id: "sid-18a", total_cost_usd: 0.01 }));',
    ]);
    let selectCall = 0;
    let releaseSelect;
    let selectingId = '';
    const accounts = {
      select: async (job) => {
        selectCall++;
        if (selectCall === 1) {
          selectingId = job.id;
          await new Promise((r) => { releaseSelect = r; });
          return { slot: '', reason: '没有可用账号' };
        }
        return { slot: 'default' };
      },
      finish: async () => {},
    };
    const cs = makeCodeSession({
      HOME: a.root, CONF_DIR: a.conf, NAME_RE: /^[\w-]+$/, accounts, usage: a.f.usage, getCfg: a.f.cfg,
      local: { env: { VPSC_LOCAL_CONTROL: '1' }, dirs: () => [a.projDir] }, bins: { claude: fakeCli }, autoBase: false,
    });
    t.after(() => cs.close());
    a.f.setCodeSolo(cs.soloApi);
    cs.events.on('solo_turn', (ev) => a.f.soloTurnEnded(ev));

    const mcp = loadBridge(a.conf, a.f.handle, { chat: 'chat1', env: { VPSC_LOCAL_CONTROL: '1' } });
    const openP = mcp.call('solo', { action: 'open', executor: 'claude', prompt: '第一单', cwd: a.projDir });
    await waitUntil(() => Boolean(releaseSelect), 5000);

    const [cStop] = await cs.handle('/flow/code/session', 'POST', new URLSearchParams(),
      async () => ({ action: 'stop', id: selectingId }), 'console');
    assert.equal(cStop, 200);
    releaseSelect();
    await openP;

    const s1 = cs._t.sessions.get(selectingId);
    assert.ok(s1, '已停止的单跳应保留为 stopped 会话，不按选账号失败清除');
    assert.equal(s1.status, 'stopped');
    assert.equal(s1.solo.state, 'stopped');
    assert.equal(cs.soloApi.hasActiveInDir(a.projDir), false);

    const rows = fs.readFileSync(path.join(a.conf, 'flow', 'usage.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    const stopRow = rows.find((r) => r.kind === 'solo' && r.id === selectingId);
    assert.ok(stopRow);
    assert.equal(stopRow.outcome, 'stopped');

    // 同目录立刻可再开
    const open2 = await mcp.call('solo', { action: 'open', executor: 'claude', prompt: '第二单', cwd: a.projDir });
    const sid2 = open2.match(/已开单跳会话 (cs[\w-]+)/)[1];
    await waitUntil(() => !['running', 'checking'].includes(cs._t.sessions.get(sid2)?.solo?.state));
    await a.f._t.soloMod.whenIdle(sid2);
    assert.equal(cs._t.sessions.get(sid2).solo.state, 'done');
  }

  // 18b：轮加入后启动前存盘失败 -> 彻底回滚（含删副本），后续可再开
  {
    const b = await setupLoopFlow(t);
    gitRepo(b.projDir, { 'app.js': 'const v = 1;\n' }, { localAuthor: true, autocrlf: false });
    const fakeCli = makeFakeClaudeCli(b.root, 'fake-claude-18b', [
      'const args = process.argv.slice(2);',
      'if (args.includes("--help")) { console.log("--permission-prompt-tool --permission-mode acceptEdits auto plan default"); process.exit(0); }',
      'console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "sid-18b", model: "claude-sonnet-4-6" }));',
      'console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "ok" }] } }));',
      'console.log(JSON.stringify({ type: "result", session_id: "sid-18b", total_cost_usd: 0.01 }));',
    ]);
    let renameCalls = 0;
    const cs = makeCodeSession({
      HOME: b.root, CONF_DIR: b.conf, NAME_RE: /^[\w-]+$/, usage: b.f.usage, getCfg: b.f.cfg,
      local: { env: { VPSC_LOCAL_CONTROL: '1' }, dirs: () => [b.projDir] }, bins: { claude: fakeCli }, autoBase: false,
      renameFile: (src, dest) => {
        renameCalls++;
        if (renameCalls === 2) throw Object.assign(new Error('ENOSPC: no space left'), { code: 'ENOSPC' });
        fs.renameSync(src, dest);
      },
    });
    t.after(() => cs.close());
    b.f.setCodeSolo(cs.soloApi);
    cs.events.on('solo_turn', (ev) => b.f.soloTurnEnded(ev));

    const mcp = loadBridge(b.conf, b.f.handle, { chat: 'chat1', env: { VPSC_LOCAL_CONTROL: '1' } });
    await assert.rejects(
      mcp.call('solo', { action: 'open', executor: 'claude', prompt: '存盘失败单', cwd: b.projDir }),
      /ENOSPC|会话保存失败/,
    );
    assert.equal(cs._t.sessions.size, 0);
    assert.equal(cs.soloApi.hasActiveInDir(b.projDir), false);
    const forksDir = path.join(b.conf, 'flow', 'code-forks');
    assert.equal(fs.existsSync(forksDir) ? fs.readdirSync(forksDir).length : 0, 0, '回滚后不得遗留副本');

    const openOk = await mcp.call('solo', { action: 'open', executor: 'claude', prompt: '重试单', cwd: b.projDir });
    const sidOk = openOk.match(/已开单跳会话 (cs[\w-]+)/)[1];
    await waitUntil(() => !['running', 'checking'].includes(cs._t.sessions.get(sidOk)?.solo?.state));
    await b.f._t.soloMod.whenIdle(sidOk);
    assert.equal(cs._t.sessions.get(sidOk).solo.state, 'done');
  }
});

// ---------------------------------------------------------------- 19. 本机红线规则、固定目标全链路核对（含延迟解析/批准/交节点前）、释放预留额度、无 verify 走普通写单
test('红线、固定目标全链路核对与预留释放：本机红线与 Win 大小写、大项目 subdir 单张改派、延迟解析/批准/交节点前核对、失败释放账号预留', async (t) => {
  // 19a：本机红线损坏 JSON 报读不出来；Win32 下大小写无关匹配
  {
    const dir = temp(t, 'r11-badlocal-');
    gitRepo(dir, { 'a.js': '1\n' }, { localAuthor: true, autocrlf: false });
    fs.mkdirSync(path.join(dir, '.vpsc'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.vpsc', 'redlines.json'), '{ bad json');
    const res = flowSolo.checkRedlines({ cwd: dir, files: [{ st: 'M', path: 'a.js' }] });
    assert.equal(res.hit, true);
    assert.match(res.reason, /红线规则读不出来/);

    fs.writeFileSync(path.join(dir, '.vpsc', 'redlines.json'), JSON.stringify({
      version: 1, rules: [{ id: 'auth', title: '认证核心', paths: ['packages/core/auth/**'] }],
    }));
    const resWin = flowSolo.checkRedlines({
      cwd: dir,
      files: [{ st: 'M', path: 'Packages/Core/auth/lib.js' }],
      platformName: 'win32',
    });
    assert.equal(resWin.hit, true);
    assert.match(resWin.reason, /认证核心/);
    assert.match(resWin.reason, /Packages\/Core\/auth\/lib\.js/);
  }

  // 19b：大项目 + subdir 改派恰好一单、无 verify 走普通写单；且 assertFixedTarget 比较到子目录、不重解旧路径
  {
    const root = temp(t, 'r12-fixed-');
    const conf = path.join(root, 'conf');
    fs.mkdirSync(conf, { recursive: true });
    platform.privateDir(conf);
    const signer = require('../../local/window-sign.js').windowSigner(conf);
    const pubDer = signer.publicKey.export({ type: 'spki', format: 'der' });
    const pubKeyId = createHash('sha256').update(pubDer).digest('hex');
    const keyDir = path.join(conf, 'window-keys');
    fs.mkdirSync(keyDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(keyDir, pubKeyId + '.pub'), pubDer, { mode: 0o600 });

    const wsDir = path.join(root, 'workspace');
    const clientDir = path.join(wsDir, 'client');
    const serverDir = path.join(wsDir, 'server');
    fs.mkdirSync(clientDir, { recursive: true });
    fs.mkdirSync(serverDir, { recursive: true });
    gitRepo(clientDir, { 'index.js': 'const c = 1;\n' }, { localAuthor: true, autocrlf: false });
    gitRepo(serverDir, { 'index.js': 'const s = 1;\n' }, { localAuthor: true, autocrlf: false });

    const f = flow({ HOME: root, CONF_DIR: conf, edition: 'loop', localControl: true }, { noTimers: true, offlineExecutors: true });
    t.after(() => f._t.saveNow());
    const regBody = { name: 'local-pc', action: 'add' };
    await f.nodes.register({ ...regBody, windowProof: signer.sign(regBody) });
    await f.nodes.handle('local-pc', '/node/hello', {
      v: 1, node: 'local-pc', version: '1.0', platform: process.platform, concurrency: 2,
      requiresApproval: true, verifyChecks: true, executors: [{ id: 'codex' }, { id: 'claude' }],
      projects: [
        { id: 'workspace', path: wsDir, label: '工作区', verify: ['npm test'], verifySuggest: [{ cmd: 'npm test', why: 'package.json' }] },
        { id: 'client', path: clientDir, label: 'client', parent: 'workspace', kind: 'code' },
        { id: 'server', path: serverDir, label: 'server', parent: 'workspace', kind: 'code' },
      ],
    });

    const cs = makeCodeSession({
      HOME: root, CONF_DIR: conf, NAME_RE: /^[\w-]+$/, usage: f.usage, getCfg: f.cfg,
      local: { env: { VPSC_LOCAL_CONTROL: '1' }, dirs: () => [wsDir] }, autoBase: false,
    });
    t.after(() => cs.close());
    f.setCodeSolo(cs.soloApi);

    const fx = await createRealSoloFixture({
      conf, cs, origDir: wsDir, project: 'workspace', subdir: 'client', turnStatus: 'failed',
      prompt: '1. 修改 client 里的文案\n2. 顺便对照 server 接口字段',
    });
    fs.writeFileSync(path.join(fx.wt.cwd, 'index.js'), 'const c = 2;\n');

    await f.soloTurnEnded({ sessionId: fx.sid, turn: 1, soloTurnId: fx.turnId, status: 'failed' });
    assert.equal(fx.session.solo.state, 'escalated');
    const jobs = f._t.jobs();
    assert.equal(jobs.length, 1);
    const escJob = jobs[0];
    assert.equal(escJob.project, 'workspace');
    assert.equal(escJob.subdir, 'client');
    assert.equal(escJob.soloFrom, fx.sid);
    assert.equal(escJob.noBatch, true);
    assert.equal(escJob.verify, 'npm test');
    assert.equal(escJob.fixedTarget.realCwd, flowSolo.normDirKey(clientDir));
    assert.equal(escJob.fixedTarget.subdir, 'client');
    assert.equal(fs.readFileSync(path.join(clientDir, 'index.js'), 'utf8'), 'const c = 1;\n');

    // 把子目录 client 换成指向 server 的软链 -> node-approve 必须拦截并让该单失败
    const [, detail] = await f.handle('/flow/job', 'GET', new URLSearchParams({ id: escJob.id }), null, 'console');
    const specHash = require('../node-proto.js').specHash(detail.start);
    const clientBak = path.join(root, 'client-bak');
    fs.renameSync(clientDir, clientBak);
    fs.symlinkSync(serverDir, clientDir, process.platform === 'win32' ? 'junction' : 'dir');

    const approveBody = { action: 'node-approve', id: escJob.id, specHash };
    const [cApp, bApp] = await f.handle('/flow/window-action', 'POST', new URLSearchParams(),
      () => ({ ...approveBody, windowProof: signer.sign(approveBody) }), 'console');
    assert.equal(cApp, 409);
    assert.match(bApp.error, /原目录或项目登记已变更/);
    assert.equal(escJob.status, 'failed');

    // 还原 clientDir 后再测「延迟解析 pendingProject」和「交给节点前 makeSpec」核对
    fs.unlinkSync(clientDir);
    fs.renameSync(clientBak, clientDir);
    const origTarget = { ...escJob.fixedTarget };

    // 延迟解析（节点离线建单 -> 节点重连把 workspace 改指新目录 -> resolvePending 必须失败、不得进入 preparing）
    const repoNew = path.join(root, 'ws-moved');
    gitRepo(path.join(repoNew, 'client'), { 'index.js': 'const x = 9;\n' }, { localAuthor: true, autocrlf: false });
    const offConfDir = temp(t, 'conf-off-');
    platform.privateDir(offConfDir);
    const s2 = require('../../local/window-sign.js').windowSigner(offConfDir);
    const pubDer2 = s2.publicKey.export({ type: 'spki', format: 'der' });
    const keyDir2 = path.join(offConfDir, 'window-keys');
    fs.mkdirSync(keyDir2, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(keyDir2, createHash('sha256').update(pubDer2).digest('hex') + '.pub'), pubDer2, { mode: 0o600 });
    const fOff = flow({ HOME: root, CONF_DIR: offConfDir, edition: 'loop', localControl: true }, { noTimers: true, offlineExecutors: true });
    t.after(() => fOff._t.saveNow());
    const offConf = fOff.nodes;
    const reg2 = { name: 'local-pc', action: 'add' };
    await offConf.register({ ...reg2, windowProof: s2.sign(reg2) });
    // 节点尚未上线，创建带 fixedTarget 的 pendingProject 单
    const pendJob = await fOff._t.create({
      executor: 'codex', node: 'local-pc', project: 'workspace', subdir: 'client', cwd: 'node:local-pc/workspace',
      mode: 'write', batch: false, from: 'claude', chat: 'chat1', prompt: '离线改派',
    }, { soloFrom: 'cs-off-1', fixedTarget: origTarget });
    assert.equal(pendJob.pendingProject, true);
    // 节点上线，但把 workspace 登记到了 repoNew
    await offConf.handle('local-pc', '/node/hello', {
      v: 1, node: 'local-pc', version: '1.0', platform: process.platform, concurrency: 2,
      requiresApproval: true, verifyChecks: true, executors: [{ id: 'codex' }],
      projects: [{ id: 'workspace', path: repoNew, label: '工作区新位置', verify: ['npm test'], trusted: true }],
    });
    assert.equal(pendJob.status, 'failed', '延迟解析核对失败必须让单失败，不得进入 preparing');
    assert.match(pendJob.error, /原目录或项目登记已变更/);

    // 交给节点前（/node/poll -> makeSpec）：trusted 项目免批准直接排队，领单前目录被换链接 -> 领单失败不发给节点
    const pollJob = await offConf.handle('local-pc', '/node/hello', {
      v: 1, node: 'local-pc', version: '1.0', platform: process.platform, concurrency: 2,
      requiresApproval: true, verifyChecks: true, executors: [{ id: 'codex' }],
      projects: [{ id: 'workspace', path: wsDir, label: '工作区', verify: ['npm test'], trusted: true }],
    }).then(() => fOff._t.create({
      executor: 'codex', node: 'local-pc', project: 'workspace', subdir: 'client', cwd: 'node:local-pc/workspace',
      mode: 'write', batch: false, from: 'claude', chat: 'chat1', prompt: '领单前核对',
    }, { soloFrom: 'cs-poll-1', fixedTarget: origTarget }));
    assert.equal(pollJob.status, 'queued');
    fs.renameSync(clientDir, clientBak);
    fs.symlinkSync(serverDir, clientDir, process.platform === 'win32' ? 'junction' : 'dir');
    const polled = await offConf.handle('local-pc', '/node/poll', { v: 1, running: [] });
    assert.equal(polled.jobs.length, 0, '交给节点前目标对不上绝不发给节点');
    await waitUntil(() => pollJob.status === 'failed', 3000);
    assert.equal(pollJob.status, 'failed');
    assert.match(pollJob.error, /原目录或项目登记已变更/);
  }

  // 19c：固定目标核对抛错时释放账号预留额度（第二版复审第 17 条）
  {
    const a = await setupLoopFlow(t);
    const repoNew = path.join(a.root, 'repo-moved-17');
    gitRepo(a.projDir, { 'app.js': '1\n' }, { localAuthor: true, autocrlf: false });
    gitRepo(repoNew, { 'app.js': '2\n' }, { localAuthor: true, autocrlf: false });
    const gitCtx = await codeView.resolveGitRoot(a.projDir);
    const fixedTarget = {
      realCwd: flowSolo.normDirKey(gitCtx.realRoot),
      gitTop: flowSolo.normDirKey(gitCtx.gitTop),
      gitCommonDir: flowSolo.normDirKey(gitCtx.gitCommonDir),
      prefix: gitCtx.prefix || '',
      projectPath: flowSolo.normDirKey(a.projDir),
      project: 'demo',
      subdir: '',
    };

    // 节点上报 accountSlots + 95% 剩余额度
    const acctRow = {
      slot: 'a1',
      at: a.now(),
      five: { left: 95, reset: a.now() + 3600000, length: 5 * 3600000 },
      week: { left: 95, reset: a.now() + 7 * 86400000, length: 7 * 86400000 },
    };
    await a.f.nodes.handle('local-pc', '/node/hello', {
      v: 1, node: 'local-pc', version: '1.0', platform: process.platform, concurrency: 2,
      requiresApproval: true, verifyChecks: true, accountSlots: true,
      executors: [{ id: 'codex', accounts: [acctRow] }],
      projects: [{ id: 'demo', path: a.projDir, label: '演示', verify: ['npm test'] }],
    });

    // 在 accounts.select 返回前更换项目登记，触发最终 assertFixedTarget 抛错
    const origSelect = a.f.accounts.select.bind(a.f.accounts);
    let releaseCalls = 0;
    const origRelease = a.f.accounts.release.bind(a.f.accounts);
    t.mock.method(a.f.accounts, 'release', (j) => { releaseCalls++; return origRelease(j); });
    t.mock.method(a.f.accounts, 'select', async (j, o) => {
      const r = await origSelect(j, o);
      // 选号并预留成功后把 demo 换到 repoNew
      await a.f.nodes.handle('local-pc', '/node/hello', {
        v: 1, node: 'local-pc', version: '1.0', platform: process.platform, concurrency: 2,
        requiresApproval: true, verifyChecks: true, accountSlots: true,
        executors: [{ id: 'codex', accounts: [acctRow] }],
        projects: [{ id: 'demo', path: repoNew, label: '换了目录', verify: ['npm test'] }],
      });
      return r;
    });

    await assert.rejects(
      a.f._t.create({
        executor: 'codex', node: 'local-pc', project: 'demo', cwd: 'node:local-pc/demo',
        mode: 'write', batch: false, from: 'claude', chat: 'chat1', prompt: '测试预留释放',
      }, { soloFrom: 'cs-r17', fixedTarget }),
      /原目录或项目登记已变更/,
    );
    assert.ok(releaseCalls >= 1, '固定目标核对抛错时必须调用 accounts.release 释放预留额度');
    assert.equal(a.f._t.jobs().length, 0);
    // 复查账号可用额度仍为 95%（未泄漏预留，如果泄漏 1% 会变成 94%）
    const check = await origSelect({ id: 'probe', executor: 'codex', node: 'local-pc', account: 'auto', model: '' }, { claim: false });
    assert.match(check.reason, /5 小时剩 95%/, '5 小时预留额度必须归零，不可从 95% 降成 94%');
    assert.match(check.reason, /周剩 95%/, '周预留额度必须归零，不可泄漏');
  }
});

// ---------------------------------------------------------------- 20. 普通会话 & 定时会话停止与正常结束与基线一致（第二版复审第 16 条）
test('普通会话与定时会话：拍 t1-start 快照时停止和正常结束的 sched_turn、lastSt、用量与基线一致', async (t) => {
  const a = await setupLoopFlow(t);
  gitRepo(a.projDir, { 'app.js': 'const v = 1;\n' }, { localAuthor: true, autocrlf: false });
  const fakeCli = makeFakeClaudeCli(a.root, 'fake-claude-20', [
    'const args = process.argv.slice(2);',
    'if (args.includes("--help")) { console.log("--permission-prompt-tool --permission-mode acceptEdits auto plan default"); process.exit(0); }',
    'console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "sid-20", model: "claude-sonnet-4-6" }));',
    'console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "巡检完毕" }] } }));',
    'console.log(JSON.stringify({ type: "result", session_id: "sid-20", total_cost_usd: 0.01 }));',
  ]);

  let pauseStartSnap = false;
  let snapSessionId = '';
  let releaseStartSnap;
  const origTake = codeView.takeSnapshot;
  t.mock.method(codeView, 'takeSnapshot', async (cwd, sid, tag, opts) => {
    if (pauseStartSnap && tag === 't1-start') {
      snapSessionId = sid;
      await new Promise((r) => { releaseStartSnap = r; });
    }
    return origTake(cwd, sid, tag, opts);
  });

  const cs = makeCodeSession({
    HOME: a.root, CONF_DIR: a.conf, NAME_RE: /^[\w-]+$/, usage: a.f.usage, getCfg: a.f.cfg,
    local: { env: { VPSC_LOCAL_CONTROL: '1' }, dirs: () => [a.projDir] }, bins: { claude: fakeCli }, autoBase: false,
  });
  t.after(() => cs.close());
  a.f.setCodeSched({ open: cs.schedOpen, state: cs.schedState });
  const schedEvents = [];
  cs.events.on('sched_turn', (ev) => {
    schedEvents.push(ev);
    a.f.schedCodeDone(ev);
  });

  // 创建定时 Code 任务
  const [cSched, sched] = await a.f.handle('/flow/schedules', 'POST', new URLSearchParams(),
    () => ({ action: 'save', title: '定时巡检', kind: 'code', executor: 'claude', prompt: '看一眼', cwd: a.projDir, every_minutes: 60 }), 'console');
  assert.equal(cSched, 200, sched.error);

  // 场景 A：定时会话在拍摄 t1-start 快照时点击停止 -> 必须发 sched_turn(stopped)、lastSt='stopped'、写 kind:'code' stopped 用量
  pauseStartSnap = true;
  const runP = a.f.handle('/flow/schedules', 'POST', new URLSearchParams(),
    () => ({ action: 'run', id: sched.id }), 'console');
  await waitUntil(() => Boolean(releaseStartSnap), 5000);
  const [cStop] = await cs.handle('/flow/code/session', 'POST', new URLSearchParams(),
    async () => ({ action: 'stop', id: snapSessionId }), 'console');
  assert.equal(cStop, 200);
  releaseStartSnap();
  await runP;

  await waitUntil(() => schedEvents.length >= 1, 5000);
  assert.equal(schedEvents[0].status, 'stopped');
  const sObj = a.f._t.scheds().find((x) => x.id === sched.id);
  assert.equal(sObj.lastSt, 'stopped', '定时任务停止后 lastSt 必须变为 stopped，不可停在 running');
  const rows1 = fs.readFileSync(path.join(a.conf, 'flow', 'usage.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  const stopCodeRow = rows1.find((r) => r.kind === 'code' && r.id === snapSessionId);
  assert.ok(stopCodeRow, '定时会话拍快照时停止必须写出本轮 kind:code 用量');
  assert.equal(stopCodeRow.status, 'stopped');
  assert.equal(stopCodeRow.lane, undefined);

  // 场景 B：定时会话正常结束 -> sched_turn(completed)、lastSt='completed'、用量 completed
  pauseStartSnap = false;
  releaseStartSnap = null;
  const [cRun2] = await a.f.handle('/flow/schedules', 'POST', new URLSearchParams(),
    () => ({ action: 'run', id: sched.id }), 'console');
  assert.equal(cRun2, 200);
  await waitUntil(() => schedEvents.length >= 2, 5000);
  assert.equal(schedEvents[1].status, 'completed');
  assert.equal(sObj.lastSt, 'completed');

  // 场景 C：普通会话拍 t1-start 快照时停止 -> 会话 stopped + 本轮 kind:code 用量 status='stopped'
  pauseStartSnap = true;
  snapSessionId = '';
  releaseStartSnap = null;
  const sendP = cs.handle('/flow/code/session', 'POST', new URLSearchParams(),
    async () => ({ action: 'send', executor: 'claude', cwd: a.projDir, text: '普通停止测试' }), 'console');
  await waitUntil(() => Boolean(releaseStartSnap), 5000);
  const plainSid = snapSessionId;
  await cs.handle('/flow/code/session', 'POST', new URLSearchParams(),
    async () => ({ action: 'stop', id: plainSid }), 'console');
  releaseStartSnap();
  await sendP;
  await waitUntil(() => !cs._t.sessions.get(plainSid).running, 5000);
  assert.equal(cs._t.sessions.get(plainSid).status, 'stopped');
  const rows2 = fs.readFileSync(path.join(a.conf, 'flow', 'usage.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  const plainRow = rows2.find((r) => r.kind === 'code' && r.id === plainSid);
  assert.ok(plainRow);
  assert.equal(plainRow.status, 'stopped');
});

// ---------------------------------------------------------------- 21. Windows 驱动测试执行者不走 .cmd（第二版复审第 18 条）
test('Windows 驱动下用 Node 可执行程序+脚本参数可通过 resolveBinInfo，不被 .cmd/.bat 限制拦住', (t) => {
  const dir = temp(t, 'solo-win-bin-');
  const conf = path.join(dir, 'conf');
  fs.mkdirSync(conf, { recursive: true });
  const fakeCli = makeFakeClaudeCli(dir, 'fake-claude-win', ['process.exit(0);']);
  const cs = makeCodeSession({
    HOME: dir, CONF_DIR: conf, NAME_RE: /^[\w-]+$/, platformName: 'win32',
    bins: { claude: fakeCli }, autoBase: false,
  });
  t.after(() => cs.close());
  const info = cs._t.resolveBinInfo('claude');
  assert.deepEqual(info.bin, fakeCli);
  assert.equal(info.reason, '');
});

// ================================================================ 第三版复审后负责人修补：每条一个回归测试
function makeRealCs(t, a, extra = {}) {
  const cs = makeCodeSession({
    HOME: a.root, CONF_DIR: a.conf, NAME_RE: /^[\w-]+$/, usage: a.f.usage, getCfg: a.f.cfg,
    local: { env: { VPSC_LOCAL_CONTROL: '1' }, dirs: () => [a.projDir] }, autoBase: false, ...extra,
  });
  t.after(() => cs.close());
  return cs;
}
function fixedTargetOf(gitCtx, projDir, project = 'demo') {
  return {
    realCwd: flowSolo.normDirKey(gitCtx.realRoot),
    gitTop: flowSolo.normDirKey(gitCtx.gitTop),
    gitCommonDir: flowSolo.normDirKey(gitCtx.gitCommonDir),
    prefix: gitCtx.prefix || '',
    projectPath: flowSolo.normDirKey(projDir),
    project,
    subdir: '',
  };
}
const helloDemo = (a, projPath, extra = {}) => a.f.nodes.handle('local-pc', '/node/hello', {
  v: 1, node: 'local-pc', version: '1.0', platform: process.platform, concurrency: 2,
  requiresApproval: true, verifyChecks: true, executors: [{ id: 'claude' }, { id: 'codex' }],
  projects: [{ id: 'demo', path: projPath, label: '演示', verify: ['npm test'], ...extra }],
});
const sessionPost = (cs, body) => cs.handle('/flow/code/session', 'POST', new URLSearchParams(), async () => body, 'console');

// 复审第 5 条：带回的是检查时拍的快照；验收命令事后改副本（改写超量、删文件、加文件）一概不带回
test('修补5 检查快照：验收事后改写 501 行、删文件、加文件都不带回，原目录只拿到检查过的内容', async (t) => {
  const verifyCmd = nodeVerifyCmd([
    'const fs = require("fs");',
    'const path = require("path");',
    'fs.writeFileSync(path.join(process.cwd(), "app.js"), Array.from({ length: 501 }, (_, i) => "line " + i).join("\\n") + "\\n");',
    'fs.unlinkSync(path.join(process.cwd(), "del.js"));',
    'fs.writeFileSync(path.join(process.cwd(), "extra.js"), "added by verify\\n");',
  ].join('\n'));
  const a = await setupLoopFlow(t, { verify: [verifyCmd] });
  gitRepo(a.projDir, { 'app.js': 'const v = 1;\n', 'del.js': 'd1\n', 'gone.js': 'bye\n' }, { localAuthor: true, autocrlf: false });
  const cs = makeRealCs(t, a);
  a.f.setCodeSolo(cs.soloApi);
  const fx = await createRealSoloFixture({ conf: a.conf, cs, origDir: a.projDir, verify: verifyCmd, nowMs: a.now() });
  fs.writeFileSync(path.join(fx.wt.cwd, 'app.js'), 'const v = 2;\n');
  fs.writeFileSync(path.join(fx.wt.cwd, 'del.js'), 'd2\n');
  fs.unlinkSync(path.join(fx.wt.cwd, 'gone.js')); // 执行者真删的文件：快照差异里是 D，照常删

  await a.f.soloTurnEnded({ sessionId: fx.sid, turn: 1, soloTurnId: fx.turnId, status: 'completed' });
  assert.equal(fx.session.solo.state, 'done', fx.session.solo.reason);
  assert.equal(fs.readFileSync(path.join(a.projDir, 'app.js'), 'utf8'), 'const v = 2;\n', '验收改写成 501 行不带回');
  assert.equal(fs.readFileSync(path.join(a.projDir, 'del.js'), 'utf8'), 'd2\n', '验收删掉的文件不删原目录');
  assert.equal(fs.existsSync(path.join(a.projDir, 'extra.js')), false, '验收新加的文件不带回');
  assert.equal(fs.existsSync(path.join(a.projDir, 'gone.js')), false, '执行者删的文件照常删');
  assert.equal(fx.session.solo.fileCount, 3);
});

// 复审第 5 条（纯函数）：只删差异里标 D 的文件；快照里没有却没标 D 的判冲突；没有快照提交一律冲突
test('修补5 bringBackFiles：只删差异里标 D 的文件；快照缺失但不是 D 判冲突；无快照提交一律冲突', async (t) => {
  const root = temp(t, 'solo-bb-');
  fs.writeFileSync(path.join(root, 'keep.js'), 'k1\n');
  const BASE = 'b'.repeat(40);
  const SNAP = 'c'.repeat(40);
  const gitOps = {
    readBaseState: async (_top, commit) => (commit === BASE
      ? { kind: 'file', exec: false, buf: Buffer.from('k1\n') }
      : { kind: 'absent' }), // 快照里没有
  };
  const r1 = await flowSolo.bringBackFiles({ origGitTop: root, forkRoot: root, baseCommit: BASE, snapCommit: SNAP, files: [{ st: 'M', path: 'keep.js' }], gitOps });
  assert.equal(r1.ok, false);
  assert.equal(r1.phase, 'precheck');
  assert.deepEqual(r1.conflicts, ['keep.js']);
  assert.equal(fs.readFileSync(path.join(root, 'keep.js'), 'utf8'), 'k1\n');
  const r2 = await flowSolo.bringBackFiles({ origGitTop: root, forkRoot: root, baseCommit: BASE, snapCommit: '', files: [{ st: 'M', path: 'keep.js' }], gitOps });
  assert.equal(r2.ok, false);
  assert.equal(r2.phase, 'precheck');
  assert.equal(fs.readFileSync(path.join(root, 'keep.js'), 'utf8'), 'k1\n');
  const r3 = await flowSolo.bringBackFiles({ origGitTop: root, forkRoot: root, baseCommit: BASE, snapCommit: SNAP, files: [{ st: 'D', path: 'keep.js' }], gitOps });
  assert.equal(r3.ok, true);
  assert.equal(fs.existsSync(path.join(root, 'keep.js')), false);
});

// 复审第 4 条：单跳没到终态时会话路由拒绝 bring-back
test('修补4 单跳没到终态时点「带回原目录」回 409，原目录不动', async (t) => {
  const a = await setupLoopFlow(t);
  gitRepo(a.projDir, { 'app.js': 'const v = 1;\n' }, { localAuthor: true, autocrlf: false });
  const cs = makeRealCs(t, a);
  a.f.setCodeSolo(cs.soloApi);
  const fx = await createRealSoloFixture({ conf: a.conf, cs, origDir: a.projDir, nowMs: a.now() });
  fs.writeFileSync(path.join(fx.wt.cwd, 'app.js'), 'const v = 2;\n');
  for (const state of ['running', 'checking']) {
    fx.session.solo.state = state;
    const [code, body] = await sessionPost(cs, { action: 'bring-back', id: fx.sid });
    assert.equal(code, 409, state);
    assert.equal(body.error, flowSolo.SOLO_BRING_BACK_BUSY_MSG);
    assert.equal(fs.readFileSync(path.join(a.projDir, 'app.js'), 'utf8'), 'const v = 1;\n');
  }
  // 自动带回占着时（终态之前的最后一步）也拒
  fx.session.solo.state = 'stuck';
  assert.equal(cs.soloApi.beginBring(fx.sid, fx.session), true);
  const [busyCode] = await sessionPost(cs, { action: 'bring-back', id: fx.sid });
  cs.soloApi.endBring(fx.sid);
  assert.equal(busyCode, 409);
  assert.equal(fs.readFileSync(path.join(a.projDir, 'app.js'), 'utf8'), 'const v = 1;\n');
});

// 复审第 7 条：删会话时并发改名不许把会话文件重新写出来
test('修补7 删除期间并发改名回 404，删完会话文件不再出现（普通会话和单跳会话）', async (t) => {
  const a = await setupLoopFlow(t);
  gitRepo(a.projDir, { 'app.js': 'const v = 1;\n' }, { localAuthor: true, autocrlf: false });
  let gate = null;
  let entered = false;
  const cs = makeRealCs(t, a, {
    removeFile: async (p, o) => {
      if (gate) { entered = true; await gate; }
      return fs.promises.rm(p, o);
    },
  });
  a.f.setCodeSolo(cs.soloApi);
  const fx = await createRealSoloFixture({ conf: a.conf, cs, origDir: a.projDir, nowMs: a.now() });
  fx.session.solo.state = 'done';
  const plain = { id: 'cs-plain-rename-1', title: '普通会话', env: 'local', cwd: a.projDir, running: false, status: 'idle', msgs: [], turns: [], queue: [], upd: 1 };
  cs._t.sessions.set(plain.id, plain);
  await cs.soloApi.save(plain, ['title', 'upd']);

  for (const id of [plain.id, fx.sid]) {
    const file = path.join(a.conf, 'flow', 'code-sessions', id + '.json');
    assert.equal(fs.existsSync(file), true, id);
    let release;
    gate = new Promise((r) => { release = r; });
    entered = false;
    const del = sessionPost(cs, { action: 'delete', id });
    assert.equal(await waitUntil(() => entered, 5000), true, id);
    let renDone = false;
    const ren = sessionPost(cs, { action: 'rename', id, title: '删除中改的名' })
      .then(([c]) => c, (e) => e.status || 500)
      .finally(() => { renDone = true; });
    const sessObj = id === plain.id ? plain : fx.session;
    // 改名要么已被拒，要么已改了内存标题、正排队等写盘锁（删除占着锁）
    assert.equal(await waitUntil(() => renDone || sessObj.title === '删除中改的名', 5000), true, id);
    release();
    gate = null;
    const [dCode, dBody] = await del;
    assert.equal(dCode, 200, dBody?.error);
    assert.equal(await ren, 404, '删除中改名必须拒绝：' + id);
    assert.equal(fs.existsSync(file), false, '删完会话文件不得重新出现：' + id);
    assert.equal(cs._t.sessions.has(id), false, id);
  }
});

// 复审第 6 条：改派中 / 带回中发消息、删会话回 409；建单返回后会话已删或被接管就把改派单撤掉
test('修补6 改派中、带回中发消息和删会话回 409；建单返回后会话已删或被接管则立即撤单', async (t) => {
  // 6a：改派中 409
  {
    const a = await setupLoopFlow(t);
    gitRepo(a.projDir, { 'app.js': 'const v = 1;\n' }, { localAuthor: true, autocrlf: false });
    const cs = makeRealCs(t, a);
    let paused = false;
    let release;
    a.f.setCodeSolo({
      ...cs.soloApi,
      save: async (s, keys) => {
        if (!paused && s.solo?.stage === 'dispatching') {
          paused = true;
          await new Promise((r) => { release = r; });
        }
        return cs.soloApi.save(s, keys);
      },
    });
    const fx = await createRealSoloFixture({ conf: a.conf, cs, origDir: a.projDir, turnStatus: 'failed', nowMs: a.now() });
    fs.writeFileSync(path.join(fx.wt.cwd, 'app.js'), 'const v = 2;\n');
    const checking = a.f.soloTurnEnded({ sessionId: fx.sid, turn: 1, soloTurnId: fx.turnId, status: 'failed' });
    assert.equal(await waitUntil(() => paused, 10000), true);

    const [sCode, sBody] = await sessionPost(cs, { action: 'send', id: fx.sid, text: '我来接着改' });
    assert.equal(sCode, 409);
    assert.equal(sBody.error, flowSolo.DISPATCHING_SEND_MSG);
    assert.equal(fx.session.msgs.filter((m) => m.role === 'user').length, 1, '被拒的消息不进会话');
    const [dCode, dBody] = await sessionPost(cs, { action: 'delete', id: fx.sid });
    assert.equal(dCode, 409);
    assert.equal(dBody.error, flowSolo.DISPATCHING_DELETE_MSG);

    release();
    await checking;
    assert.equal(fx.session.solo.state, 'escalated', fx.session.solo.reason);
    assert.equal(a.f._t.jobs().filter((j) => j.soloFrom === fx.sid).length, 1);
  }

  // 6b：带回中发消息 / 删会话 409（写第一个临时文件时停住）
  {
    let pausedBring = false;
    let releaseBring;
    const baseFs = flowSolo.makeDefaultFsOps();
    const customFs = {
      ...baseFs,
      writeTempFile: async (...args) => {
        if (!pausedBring) { pausedBring = true; await new Promise((r) => { releaseBring = r; }); }
        return baseFs.writeTempFile(...args);
      },
    };
    const b = await setupLoopFlow(t, { soloFsOps: customFs });
    gitRepo(b.projDir, { 'app.js': 'const v = 1;\n' }, { localAuthor: true, autocrlf: false });
    const cs = makeRealCs(t, b);
    b.f.setCodeSolo(cs.soloApi);
    const fx = await createRealSoloFixture({ conf: b.conf, cs, origDir: b.projDir, nowMs: b.now() });
    fs.writeFileSync(path.join(fx.wt.cwd, 'app.js'), 'const v = 2;\n');
    const checking = b.f.soloTurnEnded({ sessionId: fx.sid, turn: 1, soloTurnId: fx.turnId, status: 'completed' });
    assert.equal(await waitUntil(() => pausedBring, 10000), true);
    const [sCode, sBody] = await sessionPost(cs, { action: 'send', id: fx.sid, text: '插一句' });
    assert.equal(sCode, 409);
    assert.equal(sBody.error, flowSolo.BRINGING_SEND_MSG);
    const [dCode, dBody] = await sessionPost(cs, { action: 'delete', id: fx.sid });
    assert.equal(dCode, 409);
    assert.equal(dBody.error, flowSolo.BRINGING_DELETE_MSG);
    releaseBring();
    await checking;
    assert.equal(fx.session.solo.state, 'done', fx.session.solo.reason);
    assert.equal(fs.readFileSync(path.join(b.projDir, 'app.js'), 'utf8'), 'const v = 2;\n');
  }

  // 6c：建单返回时会话已经没了（真实 flow）-> 改派单立即撤掉，不留没人要的单
  {
    const c = await setupLoopFlow(t);
    gitRepo(c.projDir, { 'app.js': 'const v = 1;\n' }, { localAuthor: true, autocrlf: false });
    const cs = makeRealCs(t, c);
    c.f.setCodeSolo({
      ...cs.soloApi,
      // 改派单一建好就当会话已被删
      isLive: (id, ref) => cs.soloApi.isLive(id, ref) && !c.f._t.jobs().some((j) => j.soloFrom === id),
    });
    const fx = await createRealSoloFixture({ conf: c.conf, cs, origDir: c.projDir, turnStatus: 'failed', nowMs: c.now() });
    fs.writeFileSync(path.join(fx.wt.cwd, 'app.js'), 'const v = 2;\n');
    await c.f.soloTurnEnded({ sessionId: fx.sid, turn: 1, soloTurnId: fx.turnId, status: 'failed' });
    const jobs = c.f._t.jobs().filter((j) => j.soloFrom === fx.sid);
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].status, 'cancelled', '会话没了，改派单必须撤掉');
    assert.notEqual(fx.session.solo.state, 'escalated');
  }

  // 6d：建单返回时用户已接管 -> 调 withdrawJob 撤单，停为 stuck/busy，副本留给用户
  {
    const d = await setupLoopFlow(t);
    gitRepo(d.projDir, { 'app.js': 'const v = 1;\n' }, { localAuthor: true, autocrlf: false });
    const cs = makeRealCs(t, d);
    const fx = await createRealSoloFixture({ conf: d.conf, cs, origDir: d.projDir, turnStatus: 'failed', nowMs: d.now() });
    fs.writeFileSync(path.join(fx.wt.cwd, 'app.js'), 'const v = 2;\n');
    const withdrawn = [];
    const solo = flowSolo.makeSolo({
      HOME: d.root, now: d.now,
      normCode: (b) => ({ ...b, node: 'local-pc', project: 'demo', subdir: '', cwd: 'node:local-pc/demo' }),
      resolveProject: () => ({ id: 'demo', path: d.projDir }),
      canVerify: async () => ({ ok: true }),
      runVerify: async () => ({ ok: true, code: 0 }),
      createJob: async () => { fx.session.solo.userActivity = true; return { id: 'j-late' }; },
      withdrawJob: async (id) => { withdrawn.push(id); },
      usage: d.f.usage,
      usageFile: path.join(d.conf, 'flow', 'usage.jsonl'),
      getCode: () => cs.soloApi,
    });
    await solo.onTurnEnded({ sessionId: fx.sid, turn: 1, soloTurnId: fx.turnId, status: 'failed' });
    assert.deepEqual(withdrawn, ['j-late']);
    assert.equal(fx.session.solo.state, 'stuck');
    assert.equal(fx.session.solo.reasonCode, 'busy');
    assert.equal(fs.existsSync(fx.wt.root), true, '接管后副本留给用户');
  }
});

// 复审第 2 条：带回中途原目录身份失效 -> 不再回滚写入，如实列出没恢复的文件
test('修补2 带回中途项目被改登记到别的目录：不再往原目录写回滚，原因里列出未写回的文件', async (t) => {
  const baseFs = flowSolo.makeDefaultFsOps();
  let renames = 0;
  let a = null;
  let repoNew = '';
  const fsOps = {
    ...baseFs,
    rename: async (src, dest) => {
      renames++;
      await baseFs.rename(src, dest);
      if (renames === 1) await helloDemo(a, repoNew); // 第一个文件写完后，项目被重新登记到别的目录
    },
  };
  a = await setupLoopFlow(t, { soloFsOps: fsOps });
  repoNew = path.join(a.root, 'repo-moved-2');
  gitRepo(repoNew, { 'f1.js': 'other\n' }, { localAuthor: true, autocrlf: false });
  gitRepo(a.projDir, { 'f1.js': 'const f1 = 1;\n', 'f2.js': 'const f2 = 1;\n' }, { localAuthor: true, autocrlf: false });
  const cs = makeRealCs(t, a);
  a.f.setCodeSolo(cs.soloApi);
  const fx = await createRealSoloFixture({ conf: a.conf, cs, origDir: a.projDir, nowMs: a.now() });
  fs.writeFileSync(path.join(fx.wt.cwd, 'f1.js'), 'const f1 = 2;\n');
  fs.writeFileSync(path.join(fx.wt.cwd, 'f2.js'), 'const f2 = 2;\n');

  await a.f.soloTurnEnded({ sessionId: fx.sid, turn: 1, soloTurnId: fx.turnId, status: 'completed' });
  assert.equal(fx.session.solo.state, 'stuck');
  assert.equal(fx.session.solo.reasonCode, 'conflict');
  assert.equal(renames, 1, '身份失效后一次写入（含回滚）都不许再做');
  assert.equal(fs.readFileSync(path.join(a.projDir, 'f1.js'), 'utf8'), 'const f1 = 2;\n', '已写的不回滚');
  assert.equal(fs.readFileSync(path.join(a.projDir, 'f2.js'), 'utf8'), 'const f2 = 1;\n');
  assert.match(fx.session.solo.reason, /未写回：f1\.js/);
  assert.equal(fs.readFileSync(path.join(repoNew, 'f1.js'), 'utf8'), 'other\n');
});

// 复审第 8 条：固定目标失效的合入单不卡住同节点别的单
test('修补8 合入中的改派单原目录失效：只让这一单失败，同节点普通单照常领到', async (t) => {
  const a = await setupLoopFlow(t);
  gitRepo(a.projDir, { 'app.js': '1\n' }, { localAuthor: true, autocrlf: false });
  const repoNew = path.join(a.root, 'repo-moved-8');
  gitRepo(repoNew, { 'app.js': '2\n' }, { localAuthor: true, autocrlf: false });
  await helloDemo(a, a.projDir, { trusted: true });
  const fixedTarget = fixedTargetOf(await codeView.resolveGitRoot(a.projDir), a.projDir);
  const soloJob = await a.f._t.create({
    executor: 'codex', node: 'local-pc', project: 'demo', cwd: 'node:local-pc/demo',
    mode: 'write', batch: false, from: 'claude', chat: 'chat1', prompt: '改派单',
  }, { soloFrom: 'cs-fix8', fixedTarget });
  // 模拟已做完、已批准、等节点合入
  soloJob.status = 'applying';
  soloJob.sha256 = 'f'.repeat(64);
  await helloDemo(a, repoNew, { trusted: true }); // 同一个项目号改指别的目录
  const normal = await a.f._t.create({
    executor: 'codex', node: 'local-pc', project: 'demo', cwd: 'node:local-pc/demo',
    mode: 'write', batch: false, from: 'claude', chat: 'chat1', prompt: '普通单',
  });
  assert.equal(normal.status, 'queued');

  const polled = await a.f.nodes.handle('local-pc', '/node/poll', { v: 1, running: [] });
  assert.equal(polled.apply.length, 0, '失效的合入单不下发');
  assert.deepEqual(polled.jobs.map((j) => j.id), [normal.id], '普通单照常领到');
  assert.equal(soloJob.status, 'failed');
  assert.match(soloJob.error, /原目录或项目登记已变更/);
});

// 复审第 9 条：重试 / 续做 / 返工继承 fixedTarget，soloFrom 只留在第一张
test('修补9 改派单派生的单沿用固定原目录、不带来源会话号；原目录改指后自动重试建不出来', async (t) => {
  const a = await setupLoopFlow(t);
  gitRepo(a.projDir, { 'app.js': '1\n' }, { localAuthor: true, autocrlf: false });
  const fixedTarget = fixedTargetOf(await codeView.resolveGitRoot(a.projDir), a.projDir);
  const fields = (prompt) => ({
    executor: 'codex', node: 'local-pc', project: 'demo', cwd: 'node:local-pc/demo',
    mode: 'write', batch: false, from: 'claude', chat: 'chat1', prompt,
  });
  const first = await a.f._t.create(fields('改派单'), { soloFrom: 'cs-fix9', fixedTarget });
  assert.deepEqual(first.fixedTarget, fixedTarget);

  // 派生单（重试、续做、返工、重做都带 previous）沿用 fixedTarget，不带 soloFrom
  const derived = await a.f._t.create(fields('派生单'), { previous: first });
  assert.deepEqual(derived.fixedTarget, fixedTarget);
  assert.equal(derived.soloFrom, undefined);
  assert.equal(a.f.findSoloJobs('cs-fix9').length, 1, '按会话号仍只找到第一张');

  // 自动重试：原目录没变时重试单沿用 fixedTarget
  first.status = 'failed';
  first.endedAt = Date.now();
  first.retryAt = Date.now() - 1;
  await a.f._t.retryTick();
  const retry = a.f._t.jobs().find((j) => j.id === first.retried);
  assert.ok(retry, String(first.retried));
  assert.deepEqual(retry.fixedTarget, fixedTarget);
  assert.equal(retry.soloFrom, undefined);

  // 原目录改指别处后，再重试建不出来（不会派到新目录）
  retry.status = 'failed';
  retry.endedAt = Date.now();
  retry.retryAt = Date.now() - 1;
  const repoNew = path.join(a.root, 'repo-moved-9');
  gitRepo(repoNew, { 'app.js': '2\n' }, { localAuthor: true, autocrlf: false });
  await helloDemo(a, repoNew);
  const before = a.f._t.jobs().length;
  await a.f._t.retryTick();
  assert.equal(retry.retried, 'failed');
  assert.equal(a.f._t.jobs().length, before, '目录改指后重试不得建单');
});

// 复审第 13 条：批准类入口先查状态再查固定目标
test('修补13 批准入口：已合入的单不因原目录失效被改成失败；放行插件、确认影响面失效时该单失败而不是进排队', async (t) => {
  const a = await setupLoopFlow(t);
  gitRepo(a.projDir, { 'app.js': '1\n' }, { localAuthor: true, autocrlf: false });
  const repoNew = path.join(a.root, 'repo-moved-13');
  gitRepo(repoNew, { 'app.js': '2\n' }, { localAuthor: true, autocrlf: false });
  const fixedTarget = fixedTargetOf(await codeView.resolveGitRoot(a.projDir), a.projDir);
  const mk = (prompt) => a.f._t.create({
    executor: 'codex', node: 'local-pc', project: 'demo', cwd: 'node:local-pc/demo',
    mode: 'write', batch: false, from: 'claude', chat: 'chat1', prompt,
  }, { fixedTarget });
  const applied = await mk('已合入');
  const sens = await mk('等放行插件');
  const impact = await mk('等确认影响面');
  applied.status = 'applied';
  sens.status = 'awaiting-start';
  sens.sensitiveToolsBlock = { at: Date.now(), tools: ['x'] };
  impact.status = 'awaiting-impact';
  impact.impact = { text: '影响面说明', at: Date.now() };
  await helloDemo(a, repoNew);
  const win = (body) => a.f.handle('/flow/window-action', 'POST', new URLSearchParams(), () => ({ ...body, windowProof: a.signer.sign(body) }), 'console')
    .catch((e) => [e.status || 400, { error: e.message }]);

  const [c1] = await win({ action: 'node-approve', id: applied.id, specHash: 'x' });
  assert.notEqual(c1, 200);
  assert.equal(applied.status, 'applied', '已合入的单不许被改成失败');

  const [c2, b2] = await win({ action: 'allow-sensitive-tools', id: sens.id });
  assert.equal(c2, 409);
  assert.match(b2.error, /原目录或项目登记已变更/);
  assert.equal(sens.status, 'failed', '失效时直接失败，不能进排队');

  const [c3, b3] = await win({ action: 'impact-approve', id: impact.id, sha256: sha256('影响面说明') });
  assert.equal(c3, 409);
  assert.match(b3.error, /原目录或项目登记已变更/);
  assert.equal(impact.status, 'failed');
  assert.equal(impact.impact.approvedAt, undefined);
});

// 复审第 12 条：带回保留原文件权限，只按差异改可执行位
test('修补12 带回权限：原文件权限保留、只按差异改可执行位；新文件交给 umask', async (t) => {
  assert.equal(flowSolo.bringFileMode(0o600, false), 0o600);
  assert.equal(flowSolo.bringFileMode(0o640, false), 0o640);
  assert.equal(flowSolo.bringFileMode(0o600, true), 0o700);
  assert.equal(flowSolo.bringFileMode(0o644, true), 0o755);
  assert.equal(flowSolo.bringFileMode(0o750, true), 0o750);
  assert.equal(flowSolo.bringFileMode(0o755, false), 0o644);
  assert.equal(flowSolo.bringFileMode(null, false), 0o666);
  assert.equal(flowSolo.bringFileMode(null, true), 0o777);
  if (process.platform === 'win32') return; // Windows 没有 POSIX 权限位，下面的落盘核对只在 Linux / macOS 跑
  const a = await setupLoopFlow(t);
  gitRepo(a.projDir, { 'owner.js': 's1\n', 'run-cli': '#!/bin/sh\necho 1\n' }, { localAuthor: true, autocrlf: false });
  fs.chmodSync(path.join(a.projDir, 'owner.js'), 0o600);
  fs.chmodSync(path.join(a.projDir, 'run-cli'), 0o644);
  const cs = makeRealCs(t, a);
  a.f.setCodeSolo(cs.soloApi);
  const fx = await createRealSoloFixture({ conf: a.conf, cs, origDir: a.projDir, nowMs: a.now() });
  fs.writeFileSync(path.join(fx.wt.cwd, 'owner.js'), 's2\n');
  fs.writeFileSync(path.join(fx.wt.cwd, 'run-cli'), '#!/bin/sh\necho 2\n');
  fs.chmodSync(path.join(fx.wt.cwd, 'run-cli'), 0o755);
  await a.f.soloTurnEnded({ sessionId: fx.sid, turn: 1, soloTurnId: fx.turnId, status: 'completed' });
  assert.equal(fx.session.solo.state, 'done', fx.session.solo.reason);
  assert.equal(fs.statSync(path.join(a.projDir, 'owner.js')).mode & 0o777, 0o600, '原来只有本人可读，带回后不变');
  assert.equal(fs.statSync(path.join(a.projDir, 'run-cli')).mode & 0o777, 0o755, '差异里加了可执行位');
});

// 复审第 15 条：用量写成功才算记过；扫描日志失败不追加
test('修补15 用量：底层写失败不算记过、下次能补记；扫描日志失败不追加；同一会话只写一条', async (t) => {
  const dir = temp(t, 'solo-usage-');
  const usageFile = path.join(dir, 'usage.jsonl');
  const rows = [];
  let fail = true;
  const usage = { record: async (r) => { if (fail) return false; rows.push(r); fs.appendFileSync(usageFile, JSON.stringify(r) + '\n'); return true; } };
  const rec = { kind: 'solo', id: 'cs-u15-a', outcome: 'done' };
  assert.equal(await flowSolo.recordUsageDedup({ usage, usageFile, sessionId: 'cs-u15-a', record: rec }), false);
  assert.equal(rows.length, 0);
  fail = false;
  assert.equal(await flowSolo.recordUsageDedup({ usage, usageFile, sessionId: 'cs-u15-a', record: rec }), true, '写失败后下次还能补记');
  assert.equal(await flowSolo.recordUsageDedup({ usage, usageFile, sessionId: 'cs-u15-a', record: rec }), true);
  assert.equal(rows.length, 1, '同一会话只写一条');

  // 扫描日志失败（日志路径是个目录，读不了）-> 不追加
  const badFile = path.join(dir, 'is-a-dir');
  fs.mkdirSync(badFile);
  const calls = [];
  const usage2 = { record: async (r) => { calls.push(r); return true; } };
  assert.equal(await flowSolo.recordUsageDedup({ usage: usage2, usageFile: badFile, sessionId: 'cs-u15-b', record: { kind: 'solo', id: 'cs-u15-b' } }), false);
  assert.equal(calls.length, 0, '扫描日志失败绝不追加');

  // 并发两次只写一条
  const usage3Rows = [];
  let openRecord;
  const recordGate = new Promise((r) => { openRecord = r; });
  const usage3 = { record: async (r) => { await recordGate; usage3Rows.push(r); return true; } };
  const pendingBoth = Promise.all([
    flowSolo.recordUsageDedup({ usage: usage3, sessionId: 'cs-u15-c', record: { kind: 'solo', id: 'cs-u15-c' } }),
    flowSolo.recordUsageDedup({ usage: usage3, sessionId: 'cs-u15-c', record: { kind: 'solo', id: 'cs-u15-c' } }),
  ]);
  openRecord(); // 两次调用都已发起、第一次还卡在写入里时才放行
  const both = await pendingBoth;
  assert.deepEqual(both, [true, true]);
  assert.equal(usage3Rows.length, 1);

  // 单跳流程里：写失败时 usageRecorded 不置位，下次还能补
  const a = await setupLoopFlow(t);
  gitRepo(a.projDir, { 'app.js': '1\n' }, { localAuthor: true, autocrlf: false });
  const cs = makeRealCs(t, a);
  const fx = await createRealSoloFixture({ conf: a.conf, cs, origDir: a.projDir, turnStatus: 'stopped', nowMs: a.now() });
  const solo = flowSolo.makeSolo({
    HOME: a.root, now: a.now,
    normCode: () => ({}),
    resolveProject: () => ({ id: 'demo', path: a.projDir }),
    canVerify: async () => ({ ok: true }),
    runVerify: async () => ({ ok: true, code: 0 }),
    createJob: async () => ({ id: 'j-u15' }),
    usage: { record: async () => false },
    getCode: () => cs.soloApi,
  });
  await solo.onTurnEnded({ sessionId: fx.sid, turn: 1, soloTurnId: fx.turnId, status: 'stopped' });
  assert.equal(fx.session.solo.state, 'stopped');
  assert.equal(Boolean(fx.session.solo.usageRecorded), false, '没写成功不算记过');
});

// 第 1 条剩余：原因里不拼系统异常原文
test('修补1 剩余：给人看的原因只写类别和错误码，不带系统异常原文和路径；程序自己的提示照常保留', () => {
  assert.equal(flowSolo.safeErrText(new Error('目标节点已离线')), '目标节点已离线');
  assert.equal(flowSolo.safeErrText(Object.assign(new Error('EACCES: open /home/u/.ssh/id'), { code: 'EACCES' }), '读不了'), '读不了（EACCES）');
  assert.equal(flowSolo.safeErrText(Object.assign(new Error('boom'), { syscall: 'rename' }), '写入失败'), '写入失败');
  assert.equal(flowSolo.safeErrText(new Error('打不开 /home/u/private/x.js'), '出错'), '出错');
  assert.equal(flowSolo.safeErrText(new Error(''), '出错'), '出错');
});

// 会话摘要用 isSoloSession：没有一次性 turnId 的 lane:solo 会话不显示单跳状态
test('修补 摘要：lane 是 solo 但没有一次性 turnId 的会话，列表摘要里不带单跳状态', async (t) => {
  const a = await setupLoopFlow(t);
  gitRepo(a.projDir, { 'app.js': '1\n' }, { localAuthor: true, autocrlf: false });
  const cs = makeRealCs(t, a);
  const legacy = { id: 'cs-fake-solo-1', title: '旧单跳', env: 'local', cwd: a.projDir, running: false, status: 'idle', lane: 'solo', solo: { state: 'running' }, msgs: [], turns: [], queue: [], upd: 1 };
  cs._t.sessions.set(legacy.id, legacy);
  const [code, body] = await cs.handle('/flow/code/sessions', 'GET', new URLSearchParams(), null, 'console');
  assert.equal(code, 200);
  const row = body.list.find((x) => x.id === legacy.id);
  assert.ok(row);
  assert.equal(row.solo, undefined);
});

// 复审第 10 条：真正开跑前最后一次定位执行程序失败 -> 走未开跑回滚
test('修补10 第二次存盘后执行程序不见了：open 报错，会话和副本都回滚，不改派', async (t) => {
  const b = await setupLoopFlow(t);
  gitRepo(b.projDir, { 'app.js': 'const x = 1;\n' }, { localAuthor: true, autocrlf: false });
  const fakeCli = makeFakeClaudeCli(b.root, 'fake-claude-fix10', [
    'const args = process.argv.slice(2);',
    'if (args.includes("--help")) { console.log("--permission-prompt-tool --permission-mode acceptEdits auto plan default"); process.exit(0); }',
    'console.log(JSON.stringify({ type: "result", session_id: "sid-fix10", total_cost_usd: 0.01 }));',
  ]);
  const bins = { claude: fakeCli };
  let saveSeen = 0;
  const cs = makeRealCs(t, b, {
    bins,
    renameFile: (src, dest) => {
      fs.renameSync(src, dest);
      saveSeen++;
      if (saveSeen === 2) bins.claude = '';
    },
  });
  b.f.setCodeSolo(cs.soloApi);
  cs.events.on('solo_turn', (ev) => b.f.soloTurnEnded(ev));
  const mcp = loadBridge(b.conf, b.f.handle, { chat: 'chat1', env: { VPSC_LOCAL_CONTROL: '1' } });
  await assert.rejects(
    mcp.call('solo', { action: 'open', executor: 'claude', prompt: '修一下', cwd: b.projDir }),
    /未找到.*CLI/,
  );
  assert.ok(saveSeen >= 2);
  assert.equal(cs._t.sessions.size, 0);
  assert.equal(cs.soloApi.hasActiveInDir(b.projDir), false);
  const forksDir = path.join(b.conf, 'flow', 'code-forks');
  assert.equal(fs.existsSync(forksDir) ? fs.readdirSync(forksDir).length : 0, 0);
  assert.equal(b.f._t.jobs().length, 0, '没开跑不得改派');
});

test('外置存底的文件夹（没有 .git）也能单跳：开副本、核对原目录、带回、删副本，和文件夹里 .git 的结果一样；执行者环境没有 GIT_DIR', async (t) => {
  const codeBase = require('../code-base.js');
  const snapStore = require('../snap-store.js');
  // 外置存底不能放系统临时目录（AppData 里，受保护）：放 VPSC_TEST_TMP，没设就放主目录
  const extBase = process.env.VPSC_TEST_TMP || (process.platform === 'win32' ? os.homedir() : os.tmpdir());
  const run = async (ext) => {
    const top = fs.realpathSync(fs.mkdtempSync(path.join(extBase, 'solo-ext-')));
    t.after(() => fs.promises.rm(top, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 }));
    const projDir = path.join(top, 'repo'), stores = path.join(top, 'stores');
    fs.mkdirSync(projDir, { recursive: true });
    const a = await setupLoopFlow(t, { projectPath: projDir, verify: null });
    let store = null;
    if (ext) {
      fs.writeFileSync(path.join(projDir, 'app.js'), 'const v = 1;\n');
      fs.writeFileSync(path.join(projDir, 'old.js'), 'remove me\n');
      ({ store } = await codeBase.ensureLocal(projDir, a.conf, undefined, { ext: true, storeRoot: stores }));
      assert.equal(store.kind, 'ext');
      assert.equal(fs.existsSync(path.join(projDir, '.git')), false);
    } else {
      gitRepo(projDir, { 'app.js': 'const v = 1;\n', 'old.js': 'remove me\n' }, { localAuthor: true, autocrlf: false });
    }
    const probe = path.join(top, 'probe.json');
    const fakeCli = makeFakeClaudeCli(top, 'fake-claude-ext', [
      'const fs = require("fs"); const path = require("path"); const args = process.argv.slice(2);',
      'if (args.includes("--help")) { console.log("--permission-prompt-tool --permission-mode acceptEdits auto plan default"); process.exit(0); }',
      `fs.writeFileSync(${JSON.stringify(probe)}, JSON.stringify({ cwd: process.cwd(), gitDir: process.env.GIT_DIR || null, workTree: process.env.GIT_WORK_TREE || null }));`,
      'fs.writeFileSync(path.join(process.cwd(), "app.js"), "const v = 2;\\n");',
      'fs.writeFileSync(path.join(process.cwd(), "new.js"), "export const n = 1;\\n");',
      'fs.unlinkSync(path.join(process.cwd(), "old.js"));',
      'console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "sid-ext", model: "claude-sonnet-4-6" }));',
      'console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "改好了" }] } }));',
      'console.log(JSON.stringify({ type: "result", session_id: "sid-ext", total_cost_usd: 0.01 }));',
    ]);
    const cs = makeCodeSession({
      HOME: a.root, CONF_DIR: a.conf, NAME_RE: /^[\w-]+$/, usage: a.f.usage, getCfg: a.f.cfg,
      local: { env: { VPSC_LOCAL_CONTROL: '1' }, dirs: () => [projDir] }, bins: { claude: fakeCli }, autoBase: false,
      ...(ext && { snapStoreRoot: stores }),
    });
    t.after(() => cs.close());
    a.f.setCodeSolo(cs.soloApi);
    cs.events.on('solo_turn', (ev) => a.f.soloTurnEnded(ev));
    const mcp = loadBridge(a.conf, a.f.handle, { chat: 'chat1', env: { VPSC_LOCAL_CONTROL: '1' } });
    const openMsg = await mcp.call('solo', { action: 'open', executor: 'claude', prompt: '改 app、加 new、删 old', cwd: projDir });
    const sid = openMsg.match(/已开单跳会话 (cs[\w-]+)/)[1];
    const s = cs._t.sessions.get(sid);
    const forkRoot = s.solo.origin.forkRoot;
    if (ext) {
      assert.equal(s.forkOf.store?.gitDir, store.gitDir, '副本记下原目录的外置存底');
      assert.equal(s.solo.origin.ext, true);
      assert.equal(flowSolo.normDirKey(s.solo.origin.gitCommonDir), flowSolo.normDirKey(store.gitDir), 'git-common-dir 认的是外置存底');
    }
    await waitUntil(() => !['running', 'checking'].includes(s.solo.state));
    await a.f._t.soloMod.whenIdle(sid);
    const seen = JSON.parse(fs.readFileSync(probe, 'utf8'));
    assert.equal(flowSolo.normDirKey(seen.cwd).startsWith(flowSolo.normDirKey(path.join(a.conf, 'flow'))), true, '执行者在副本里跑');
    assert.deepEqual([seen.gitDir, seen.workTree], [null, null], '执行者环境里没有 GIT_DIR / GIT_WORK_TREE');
    assert.equal(fs.existsSync(path.join(projDir, '.git')), !ext, '外置存底的文件夹仍然没有 .git');
    if (ext) {
      const wts = execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: projDir, env: snapStore.gitOpts(store).env, encoding: 'utf8', windowsHide: true });
      assert.equal(wts.split(/\r?\n/).filter((l) => l.startsWith('worktree ')).length, 1, '副本从存底的 worktree 登记里删掉');
      assert.equal(s.store?.gitDir, store.gitDir, '回到原目录后按外置存底用');
    } else {
      assert.equal(s.store, undefined);
    }
    return {
      state: s.solo.state,
      reasonCode: s.solo.reasonCode || '',
      files: (s.solo.result?.files || []).map((f) => f.path).sort(),
      app: fs.readFileSync(path.join(projDir, 'app.js'), 'utf8'),
      added: fs.readFileSync(path.join(projDir, 'new.js'), 'utf8'),
      oldGone: !fs.existsSync(path.join(projDir, 'old.js')),
      forkGone: !fs.existsSync(forkRoot),
      cwdBack: flowSolo.normDirKey(s.cwd) === flowSolo.normDirKey(projDir),
      jobs: a.f._t.jobs().length,
    };
  };
  const folderRes = await run(false);
  const extRes = await run(true);
  assert.equal(folderRes.state, 'done');
  assert.deepEqual(extRes, folderRes);
});