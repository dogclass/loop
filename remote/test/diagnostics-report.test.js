'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = fs.promises;
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const flowMod = require('../flow.js');
const diagMod = require('../diagnostics-report.js');

async function rmDir(dir) {
  await fsp.rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
}

function assertOnlyKeys(obj, allowed, label) {
  assert.ok(obj && typeof obj === 'object' && !Array.isArray(obj), `${label} 必须是对象`);
  const extra = Object.keys(obj).filter((k) => !allowed.includes(k));
  assert.deepEqual(extra, [], `${label} 出现了白名单外字段: ${extra.join(', ')}`);
}

test('A4：报障包严格白名单、零敏感信息泄漏、/doctor 脱敏、未知 id 返回 found:false、鉴权 403', async (t) => {
  const tmp = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), 'diag-rep-')));
  t.after(() => rmDir(tmp));
  const home = path.join(tmp, 'home', 'alice_secret_user');
  const conf = path.join(home, '.config', 'vpsc');
  const flowDir = path.join(conf, 'flow');
  const codeDir = path.join(flowDir, 'code-sessions');
  fs.mkdirSync(codeDir, { recursive: true });

  // 所有埋入的敏感金丝雀（绝对不能出现在报障包 JSON 字符串里）
  const CANARIES = [
    'sk-ant-api03-SECRET_CLAUDE_KEY_999',
    'sk-proj-SECRET_OPENAI_KEY_888',
    'sk-deepseek-SECRET_DS_KEY_777',
    'vpsc-node-secret-token-123456',
    'secret-oauth-bearer-xyz',
    'windowProof-hmac-secret-ticket-999',
    'alice.secret@private.example.com',
    'bob.owner@corp.example.org',
    'SUPER_SECRET_PROMPT_BODY_DO_NOT_LEAK',
    'SECRET_USER_CHAT_CONTENT',
    'SECRET_ASSISTANT_REPLY',
    'SECRET_CODE_DISCUSSION',
    'SECRET_PATCH_LINE',
    'alice_secret_user',
    'BobSecretWin',
    'at secretInternalFn',
    'secretExtraField',
    'SECRET_TITLE_SHOULD_NOT_LEAK',
    'SECRET_VERIFY_CMD_TOKEN',
  ];

  // 1) 配置里埋入假 API key、带家目录路径、邮箱、窗口票据等
  fs.writeFileSync(path.join(flowDir, 'config.json'), JSON.stringify({
    deepseekKey: 'sk-deepseek-SECRET_DS_KEY_777',
    verify: { [path.join(home, 'repo')]: 'npm test --token=SECRET_VERIFY_CMD_TOKEN' },
    defaultPerson: 'alice.secret@private.example.com',
    windowProof: 'windowProof-hmac-secret-ticket-999',
    secretExtraField: 'leaked-cfg',
  }));

  // 2) 任务里埋入提示词、补丁原文、家目录路径、API key、堆栈、白名单外字段
  fs.writeFileSync(path.join(flowDir, 'jobs.json'), JSON.stringify([
    {
      id: 'j-diag-1',
      status: 'failed',
      executor: 'codex',
      model: 'gpt-5-codex',
      level: 'mid',
      createdAt: 1700000000000,
      startedAt: 1700000001000,
      endedAt: 1700000015000,
      round: 2,
      files: [{ path: 'src/a.js', st: 'M' }, { path: 'src/b.js', st: 'A' }],
      title: 'SECRET_TITLE_SHOULD_NOT_LEAK',
      prompt: 'SUPER_SECRET_PROMPT_BODY_DO_NOT_LEAK sk-ant-api03-SECRET_CLAUDE_KEY_999',
      cwd: path.join(home, 'projects', 'repo'),
      patch: 'diff --git a/secret.js b/secret.js\n+const SECRET_PATCH_LINE = 42;',
      error: `Error: ENOENT: no such file ${path.join(home, 'missing.txt')} with sk-proj-SECRET_OPENAI_KEY_888\n    at secretInternalFn (${path.join(home, 'app.js')}:99:12)`,
      secretExtraField: 'leaked-job',
    },
  ]));

  // 3) 定时任务里埋入提示词、邮箱、堆栈、白名单外字段
  fs.writeFileSync(path.join(flowDir, 'schedules.json'), JSON.stringify([
    {
      id: 'sc-diag-1',
      title: 'SECRET_TITLE_SHOULD_NOT_LEAK',
      on: true,
      fails: 1,
      lastSt: 'failed',
      when: { kind: 'every', mins: 30 },
      note: `HTTP 401 unauthorized for bob.owner@corp.example.org\n    at secretInternalFn (C:\\Users\\BobSecretWin\\run.js:12:4)`,
      job: {
        prompt: 'SUPER_SECRET_PROMPT_BODY_DO_NOT_LEAK',
        cwd: path.join(home, 'sched-repo'),
      },
      secretExtraField: 'leaked-sched',
    },
  ]));

  // 4) 主控对话里埋入对话正文、API key、邮箱、家目录路径、堆栈
  fs.writeFileSync(path.join(flowDir, 'chats.json'), JSON.stringify([
    {
      id: 'c-diag-1',
      title: 'SECRET_TITLE_SHOULD_NOT_LEAK',
      master: 'claude',
      model: 'claude-opus-4-6',
      cwd: path.join(home, 'chat-repo'),
      slot: 'alice.secret@private.example.com',
      running: false,
      msgs: [
        { n: 1, role: 'user', text: 'SECRET_USER_CHAT_CONTENT sk-ant-api03-SECRET_CLAUDE_KEY_999' },
        { n: 2, role: 'assistant', text: 'SECRET_ASSISTANT_REPLY Bearer secret-oauth-bearer-xyz' },
        { n: 3, role: 'sys', err: true, text: `Claude 出错（退出码 1）：timed out at secretInternalFn (${path.join(home, 'cl.js')}:10:2)` },
      ],
      secretExtraField: 'leaked-chat',
    },
  ]));

  // 5) Code 会话里埋入对话正文、提示词、令牌、家目录路径、堆栈
  fs.writeFileSync(path.join(codeDir, 'cs-diag-1.json'), JSON.stringify({
    id: 'cs-diag-1',
    title: 'SECRET_TITLE_SHOULD_NOT_LEAK',
    executor: 'agy',
    model: 'gemini-4-neon',
    permMode: 'ask',
    cwd: 'C:\\Users\\BobSecretWin\\code-proj',
    running: false,
    status: 'failed',
    msgs: [
      { n: 1, role: 'user', text: 'SECRET_CODE_DISCUSSION sk-proj-SECRET_OPENAI_KEY_888', turnN: 1 },
      { n: 2, role: 'sys', err: true, text: 'Error: EACCES permission denied at secretInternalFn (C:\\Users\\BobSecretWin\\x.js:5:1)', turnN: 1 },
    ],
    turns: [{ n: 1, status: 'failed' }],
    secretExtraField: 'leaked-code',
  }));

  // 6) 创建真实节点与真实节点令牌（由 nodes.register 写入 64 位十六进制令牌，并在 hello 中上报带家目录路径和白名单外字段）
  const flow = flowMod({
    HOME: home,
    CONF_DIR: conf,
    edition: 'loop',
    localControl: false,
    features: { chat: true, codeMode: true, toolsSkills: true, actionRegistry: true },
  }, {
    noTimers: true,
    version: '2.9.0',
    gitCommit: 'abcdef1234567',
  });
  const reg = await flow.nodes.register({ action: 'add', name: 'win-box' });
  const nodeToken = reg.token;
  CANARIES.push(nodeToken);
  await flow.nodes.handle('win-box', '/node/hello', {
    v: 1,
    node: 'win-box',
    platform: 'win32',
    version: '1.2.3',
    concurrency: 2,
    requiresApproval: true,
    fileList: true,
    viewCheck: true,
    revertCheck: true,
    executors: [{ id: 'claude', caps: { version: '2.1.331', resume: { supported: true } } }],
    projects: [{ id: 'p1', label: 'p1', path: 'C:\\Users\\BobSecretWin\\work\\app' }],
    secretExtraField: 'leaked-node',
  });

  // 注入带敏感信息的 /doctor 结果（含路径、邮箱、密钥、堆栈）
  flow._t.setLastDoctor({
    checkedAt: 1700000099000,
    summary: { total: 2, ok: 1, failed: 1 },
    checks: [
      {
        area: 'control',
        item: 'auth:claude:alice.secret@private.example.com',
        ok: false,
        detail: `token expired for sk-ant-api03-SECRET_CLAUDE_KEY_999 at secretInternalFn (${path.join(home, 'auth.js')}:1:1)`,
        fix: `登录 ${path.join(home, '.claude')}`,
      },
      {
        area: 'project',
        item: 'path',
        ok: true,
        detail: `项目目录存在：${path.join(home, 'projects', 'repo')}`,
      },
    ],
  });

  // 鉴权检查：仅控制台 / 窗口来源允许，其余（手机端、MCP、非窗口 client、节点来源、真实节点令牌）一律 403
  const qAll = new URLSearchParams({
    route: 'chat',
    route_submit: 'code',
    module: 'job,node,sched',
    job: 'j-diag-1',
    chat: 'c-diag-1',
    code: 'cs-diag-1',
    node: 'win-box',
    sched: 'sc-diag-1',
  });
  for (const badSource of ['feishu', 'mcp', 'client', 'node', '']) {
    const [st] = await flow.handle('/flow/diagnostics/report', 'GET', qAll, async () => ({}), badSource);
    assert.equal(st, 403, `source=${badSource || '(empty)'} 必须 403`);
  }

  // 真实节点令牌经 flow.nodes.http 访问 /flow/diagnostics/report -> 403
  const nodeReply = await new Promise((resolve) => {
    flow.nodes.http(
      { method: 'GET', headers: {} },
      {},
      '/flow/diagnostics/report',
      nodeToken,
      (a, b) => a === b,
      false,
      (_res, status, body) => resolve([status, body])
    );
  });
  assert.equal(nodeReply[0], 403, '节点令牌调用报障包接口必须 403');

  // 控制台窗口来源调用 -> 200
  const [okStatus, report] = await flow.handle('/flow/diagnostics/report', 'GET', qAll, async () => ({}), 'console');
  assert.equal(okStatus, 200, report.error);

  // 关键断言 1：回包 JSON 字符串里绝不出现任何敏感金丝雀！
  const json = JSON.stringify(report);
  for (const canary of CANARIES) {
    assert.equal(json.includes(canary), false, `报障包泄露了敏感内容: ${canary}`);
  }

  // 关键断言 2：严格白名单字段检查
  assertOnlyKeys(report, ['schemaVersion', 'generatedAt', 'modules', 'global', 'context'], 'report');
  assertOnlyKeys(report.global, ['edition', 'version', 'gitCommit', 'platform', 'nodeVersion', 'features', 'nodes', 'executors', 'doctor'], 'report.global');
  assert.equal(report.global.version, '2.9.0');
  assert.equal(report.global.gitCommit, 'abcdef1');
  assert.equal(report.global.platform, process.platform);
  assert.equal(report.global.nodeVersion, process.version);
  assert.deepEqual(report.global.features, { chat: true, codeMode: true, toolsSkills: true, actionRegistry: true });
  assertOnlyKeys(report.global.nodes, ['total', 'online'], 'report.global.nodes');
  for (const ex of report.global.executors) {
    assertOnlyKeys(ex, ['id', 'available', 'installed', 'loggedIn', 'unavailableCode'], 'report.global.executors[]');
  }
  assertOnlyKeys(report.global.doctor, ['checkedAt', 'summary', 'checks'], 'report.global.doctor');
  assertOnlyKeys(report.global.doctor.summary, ['total', 'ok', 'failed'], 'report.global.doctor.summary');
  for (const chk of report.global.doctor.checks) {
    assertOnlyKeys(chk, ['area', 'item', 'ok', 'code'], 'report.global.doctor.checks[]');
  }
  assert.equal(report.global.doctor.checks[0].item, 'auth:claude');
  assert.equal(report.global.doctor.checks[0].code, 'auth');

  // 关键断言 3：context 按 route ∪ route_submit ∪ module 取并集且路由优先
  assert.deepEqual(report.modules, ['chat', 'code', 'job', 'node', 'sched']);
  assert.deepEqual(Object.keys(report.context), ['chat', 'code', 'job', 'node', 'sched']);

  // 各模块白名单与字段值检查
  assertOnlyKeys(report.context.job, ['id', 'found', 'status', 'executor', 'model', 'level', 'createdAt', 'startedAt', 'endedAt', 'durationMs', 'turns', 'changedFilesCount', 'errorCode'], 'context.job');
  assert.equal(report.context.job.found, true);
  assert.equal(report.context.job.durationMs, 14000);
  assert.equal(report.context.job.turns, 2);
  assert.equal(report.context.job.changedFilesCount, 2);
  assert.equal(report.context.job.errorCode, 'ENOENT');

  assertOnlyKeys(report.context.chat, ['id', 'found', 'executor', 'model', 'permMode', 'messageCount', 'turns', 'running', 'lastTurnStatus', 'errorCode'], 'context.chat');
  assert.equal(report.context.chat.messageCount, 3);
  assert.equal(report.context.chat.turns, 1);
  assert.equal(report.context.chat.lastTurnStatus, 'failed');
  assert.equal(report.context.chat.errorCode, 'timeout');

  assertOnlyKeys(report.context.code, ['id', 'found', 'executor', 'model', 'permMode', 'messageCount', 'turns', 'running', 'lastTurnStatus', 'errorCode'], 'context.code');
  assert.equal(report.context.code.executor, 'agy');
  assert.equal(report.context.code.permMode, 'ask');
  assert.equal(report.context.code.messageCount, 2);
  assert.equal(report.context.code.turns, 1);
  assert.equal(report.context.code.lastTurnStatus, 'failed');
  assert.equal(report.context.code.errorCode, 'EACCES');

  assertOnlyKeys(report.context.node, ['name', 'found', 'platform', 'online', 'version', 'capabilities'], 'context.node');
  assert.equal(report.context.node.name, 'win-box');
  assert.equal(report.context.node.platform, 'win32');
  assert.equal(report.context.node.capabilities.executors[0].id, 'claude');

  assertOnlyKeys(report.context.sched, ['id', 'found', 'schedule', 'status', 'lastResultCode'], 'context.sched');
  assert.equal(report.context.sched.schedule, 'every:30m');
  assert.equal(report.context.sched.status, 'enabled');
  assert.equal(report.context.sched.lastResultCode, 'auth');

  // 关键断言 4：查不到的 id 返回 { id, found: false }，不报错
  const qMiss = new URLSearchParams({
    job: 'no-such-job',
    chat: 'no-such-chat',
    code: 'no-such-code',
    node: 'no-such-node',
    sched: 'no-such-sched',
  });
  const [ms, miss] = await flow.handle('/flow/diagnostics/report', 'GET', qMiss, async () => ({}), 'console');
  assert.equal(ms, 200);
  assert.deepEqual(miss.context.job, { id: 'no-such-job', found: false });
  assert.deepEqual(miss.context.chat, { id: 'no-such-chat', found: false });
  assert.deepEqual(miss.context.code, { id: 'no-such-code', found: false });
  assert.deepEqual(miss.context.node, { id: 'no-such-node', found: false });
  assert.deepEqual(miss.context.sched, { id: 'no-such-sched', found: false });

  // 关键断言 5：真实运行 /doctor 动作后，报障包自动带入最新脱敏后的自检结果
  const [docSt, docRes] = await flow.handle('/flow/act', 'POST', new URLSearchParams(), async () => ({ action: 'doctor', args: { cwd: home } }), 'console');
  assert.equal(docSt, 200, docRes.error);
  const [okAfterDoc, repAfterDoc] = await flow.handle('/flow/diagnostics/report', 'GET', new URLSearchParams(), async () => ({}), 'console');
  assert.equal(okAfterDoc, 200);
  assert.ok(repAfterDoc.global.doctor && repAfterDoc.global.doctor.checks.length > 0);
  const jsonAfterDoc = JSON.stringify(repAfterDoc);
  assert.equal(jsonAfterDoc.includes('alice_secret_user'), false, '/doctor 自检结果里的家目录用户名绝不能泄露');
  assert.equal(jsonAfterDoc.includes('SECRET_VERIFY_CMD_TOKEN'), false, '/doctor 自检结果里的验收命令绝不能泄露');
});

test('A4 纯函数：错误归类码、家目录脱敏与路由并集优先级', () => {
  assert.equal(diagMod.classifyErrorCode('Error: ENOENT no such file'), 'ENOENT');
  assert.equal(diagMod.classifyErrorCode('Error: EACCES permission denied'), 'EACCES');
  assert.equal(diagMod.classifyErrorCode('request timed out after 30s'), 'timeout');
  assert.equal(diagMod.classifyErrorCode('process exited with 1'), 'exit-code');
  assert.equal(diagMod.classifyErrorCode('HTTP 401 unauthorized'), 'auth');
  assert.equal(diagMod.classifyErrorCode('Individual quota reached. Resets in 2h30m', { executor: 'agy' }), 'agy_quota');
  assert.equal(diagMod.classifyErrorCode('额度已用完'), 'quota');
  assert.equal(diagMod.classifyErrorCode('something totally weird'), 'unknown');
  assert.equal(diagMod.classifyErrorCode(''), '');

  assert.equal(diagMod.maskHome('/home/secret_user/work/a.js', '/home/secret_user'), '~/work/a.js');
  assert.equal(diagMod.maskHome('C:\\Users\\AliceWin\\work\\a.js', 'C:\\Users\\AliceWin'), '~\\work\\a.js');
  assert.equal(diagMod.maskHome('/Users/OtherPerson/code/b.js', ''), '~/code/b.js');

  assert.deepEqual(
    diagMod.resolveModules({ route: 'sched', route_submit: 'code', module: 'job,chat,sched' }),
    ['sched', 'code', 'job', 'chat']
  );
});
