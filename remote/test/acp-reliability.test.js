'use strict';
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = fs.promises;
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const { open, connect } = require('../acp-client.js');
const flowChat = require('../flow-chat.js');
const { ID: AGY_ID } = require('../flow-chat-agy.js');
const createCodeSession = require('../code-session.js');
const { waitFor } = require('./helpers/wait-for.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function rmDir(dir) {
  await fsp.rm(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 });
}
// 临时目录等整个文件跑完再删：node:test 的 t.after 按注册顺序执行，目录先注册就会先于「关进程」被删，
// Windows 上子进程还占着目录会 EBUSY，删目录的钩子一抛错，后面关进程的钩子也不跑了，残留进程让测试永远不退出
const tmpDirs = [];
after(async () => { for (const d of tmpDirs) await rmDir(d).catch(() => { /* 尽力清理 */ }); });

// 假 ACP 进程脚本：按环境变量 / 参数控制各种故障、沉默、权限挂起和重试计数
const FAKE_ACP_SCRIPT = `'use strict';
const fs = require('node:fs');
const readline = require('node:readline');

const [stateFile, mode] = process.argv.slice(2);
const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
state.spawns = (state.spawns || 0) + 1;
const attempt = state.spawns;
fs.writeFileSync(stateFile, JSON.stringify(state));

const write = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const record = (method, params) => {
  const cur = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  cur.calls = cur.calls || [];
  cur.calls.push({ attempt, method, params });
  fs.writeFileSync(stateFile, JSON.stringify(cur));
};

let sid = 'sess-rel-1';
let promptId = null;
let permTimer = null;

if (mode === 'crash-once-on-spawn' && attempt === 1) {
  process.exit(23);
}

readline.createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const { id, method, params } = msg;
  if (method) record(method, params);

  if (method === 'initialize') {
    if (mode === 'init-fail-once' && attempt === 1) {
      write({ jsonrpc: '2.0', id, error: { code: -32000, message: 'boot glitch' } });
      return;
    }
    if (mode === 'init-exit-once' && attempt === 1) {
      process.exit(19);
    }
    if (mode === 'init-hang-once' && attempt === 1) return; // 进程活着但握手不回

    write({ jsonrpc: '2.0', id, result: { protocolVersion: 1, agentInfo: { name: 'fake-agy', version: '1.5.27' } } });
    return;
  }

  if (method === 'session/new' || method === 'session/resume' || method === 'session/load') {
    if (mode === 'new-hang-always') return; // 建 / 续会话一直不回
    if (mode === 'new-fail-always') {
      write({ jsonrpc: '2.0', id, error: { code: -32001, message: 'session failed' } });
      return;
    }
    if (mode === 'new-fail-once' && attempt === 1) {
      write({ jsonrpc: '2.0', id, error: { code: -32001, message: 'first new failed' } });
      return;
    }
    sid = params?.sessionId || sid;
    write({
      jsonrpc: '2.0',
      id,
      result: {
        sessionId: sid,
        models: { currentModelId: 'gemini-4-neon', availableModels: [{ modelId: 'gemini-4-neon' }] },
        modes: { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'accept-edits' }, { id: 'auto' }, { id: 'plan' }] },
      },
    });
    return;
  }

  if (method === 'session/set_mode' || method === 'session/set_model' || method === 'session/set_config_option') {
    write({ jsonrpc: '2.0', id, result: {} });
    return;
  }

  if (method === 'session/prompt') {
    promptId = id;
    if (mode === 'prompt-fail') {
      write({ jsonrpc: '2.0', id, error: { code: -32002, message: 'prompt exploded' } });
      return;
    }
    if (mode === 'silent-timeout') {
      return; // 故意不回任何 update 或 result
    }
    if (mode === 'updates-then-finish') {
      let n = 0;
      const iv = setInterval(() => {
        n++;
        write({
          jsonrpc: '2.0',
          method: 'session/update',
          params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '片' + n + '。' } } },
        });
        if (n >= 5) {
          clearInterval(iv);
          write({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'end_turn' } });
        }
      }, 70);
      return;
    }
    if (mode === 'updates-forever') {
      setInterval(() => {
        write({
          jsonrpc: '2.0',
          method: 'session/update',
          params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '活。' } } },
        });
      }, 40);
      return;
    }
    if (mode === 'wait-permission-ok' || mode === 'wait-permission-then-silent') {
      write({
        jsonrpc: '2.0',
        method: 'session/request_permission',
        id: 'perm-1',
        params: {
          sessionId: sid,
          toolCall: { toolCallId: 'tc-1', kind: 'execute', title: 'run test' },
          options: [
            { kind: 'allow_once', optionId: 'allow-1' },
            { kind: 'reject_once', optionId: 'reject-1' },
          ],
        },
      });
      return;
    }
    write({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '正常完成。' } } },
    });
    write({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
    return;
  }

  if (!method && id === 'perm-1') {
    record('permission_reply', msg.result);
    if (mode === 'wait-permission-then-silent') {
      return; // 批准后故意沉默，测试计时器恢复
    }
    permTimer = setTimeout(() => {
      write({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '批准后继续完成。' } } },
      });
      write({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'end_turn' } });
    }, 30);
    return;
  }

  if (method === 'session/cancel' && promptId != null) {
    clearTimeout(permTimer);
    write({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'cancelled' } });
  }
}).on('close', () => process.exit(0));
`;

async function makeFixture(t, mode) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'acp-rel-'));
  const script = path.join(dir, 'fake-acp.js');
  const stateFile = path.join(dir, 'state.json');
  await fsp.writeFile(script, FAKE_ACP_SCRIPT, 'utf8');
  await fsp.writeFile(stateFile, JSON.stringify({ spawns: 0, calls: [] }), 'utf8');
  tmpDirs.push(dir);
  const readState = () => JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  const command = { cmd: process.execPath, args: [script, stateFile, mode] };
  return { dir, script, stateFile, command, readState };
}

test('A6.1：等批准期间沉默超过无响应超时仍不判超时；批准后正常完成', async (t) => {
  const fx = await makeFixture(t, 'wait-permission-ok');
  const client = open({ command: fx.command, cwd: fx.dir, grace: 20, timeout: 5000, idleTimeout: 150, permissionTimeout: 0 });
  t.after(() => client.close().catch(() => { /* 已关闭 */ }));
  await client.initialize();
  const { sessionId } = await client.newSession({ cwd: fx.dir, mcpServers: [] });
  const chunks = [];
  const res = await client.prompt(sessionId, '需要批准', {
    onUpdate(u) { if (u?.content?.text) chunks.push(u.content.text); },
    async onPermission(_call, options) {
      // 沉默等待 400ms，远超 150ms 无响应超时
      await sleep(400); // guard:ok 测 acp-client 真实 idleTimeout(150ms) 在等批准期间暂停不触发，无假时钟注入点
      return options.find((o) => o.kind === 'allow_once').optionId;
    },
  });
  assert.equal(res.stopReason, 'end_turn');
  assert.match(chunks.join(''), /批准后继续完成/);
});

test('A6.1：批准后恢复无响应计时；批准后继续沉默按无响应超时报错', async (t) => {
  const fx = await makeFixture(t, 'wait-permission-then-silent');
  const client = open({ command: fx.command, cwd: fx.dir, grace: 20, timeout: 5000, idleTimeout: 150, permissionTimeout: 0 });
  t.after(() => client.close().catch(() => { /* 已关闭 */ }));
  await client.initialize();
  const { sessionId } = await client.newSession({ cwd: fx.dir, mcpServers: [] });
  let approvedAt = 0;
  await assert.rejects(
    client.prompt(sessionId, '批准后沉默', {
      async onPermission(_call, options) {
        await sleep(320); // guard:ok 测 acp-client 真实 idleTimeout(150ms) 在等批准期间暂停、批准后恢复计时，无假时钟注入点
        approvedAt = Date.now();
        return options.find((o) => o.kind === 'allow_once').optionId;
      },
    }),
    /超时/
  );
  assert.ok(approvedAt > 0, '必须先走完批准，不该在等批准期间超时');
  assert.ok(Date.now() - approvedAt >= 110, '批准后应重新按无响应超时计时');
});

test('A6.1：没在等批准时沉默按无响应超时报错；持续收到 update 重置计时；超总上限仍超时', async (t) => {
  // 1) 沉默 -> 无响应超时
  const fxSilent = await makeFixture(t, 'silent-timeout');
  const c1 = open({ command: fxSilent.command, cwd: fxSilent.dir, grace: 20, timeout: 5000, idleTimeout: 140, permissionTimeout: 0 });
  t.after(() => c1.close().catch(() => { /* 已关闭 */ }));
  await c1.initialize();
  const s1 = await c1.newSession({ cwd: fxSilent.dir, mcpServers: [] });
  await assert.rejects(c1.prompt(s1.sessionId, '无声'), /超时/);

  // 2) 持续收到 update：总耗时 > 350ms，超过单次无响应超时 160ms，但每次间隔 70ms -> 正常完成
  const fxAlive = await makeFixture(t, 'updates-then-finish');
  const c2 = open({ command: fxAlive.command, cwd: fxAlive.dir, grace: 20, timeout: 5000, idleTimeout: 160, maxTimeout: 3000, permissionTimeout: 0 });
  t.after(() => c2.close().catch(() => { /* 已关闭 */ }));
  await c2.initialize();
  const s2 = await c2.newSession({ cwd: fxAlive.dir, mcpServers: [] });
  const chunks = [];
  const r2 = await c2.prompt(s2.sessionId, '慢速流式', { onUpdate(u) { if (u?.content?.text) chunks.push(u.content.text); } });
  assert.equal(r2.stopReason, 'end_turn');
  assert.equal(chunks.length, 5);

  // 3) 一直发 update 但超过总上限 maxTimeout -> 判总时长超时
  const fxForever = await makeFixture(t, 'updates-forever');
  const c3 = open({ command: fxForever.command, cwd: fxForever.dir, grace: 20, timeout: 5000, idleTimeout: 200, maxTimeout: 280, permissionTimeout: 0 });
  t.after(() => c3.close().catch(() => { /* 已关闭 */ }));
  await c3.initialize();
  const s3 = await c3.newSession({ cwd: fxForever.dir, mcpServers: [] });
  await assert.rejects(c3.prompt(s3.sessionId, '永不结束'), /总时长超时/);
});

test('A6.1：第一次 initialize 失败（报错或立即退出）第二次成功能正常对话', async (t) => {
  for (const mode of ['init-fail-once', 'init-exit-once', 'crash-once-on-spawn']) {
    const fx = await makeFixture(t, mode);
    const conn = await connect(
      { command: fx.command, cwd: fx.dir, grace: 20, timeout: 2000, permissionTimeout: 0 },
      { sessionParams: { cwd: fx.dir, mcpServers: [] }, retries: 1, retryDelay: 40 }
    );
    t.after(() => conn.client.close().catch(() => { /* 已关闭 */ }));
    assert.equal(conn.attempts, 2, mode);
    const chunks = [];
    const r = await conn.client.prompt(conn.session.sessionId, '你好', { onUpdate(u) { if (u?.content?.text) chunks.push(u.content.text); } });
    assert.equal(r.stopReason, 'end_turn');
    assert.match(chunks.join(''), /正常完成/);
    assert.equal(fx.readState().spawns, 2, mode);
  }
});

test('A6.1：session/new 两次都失败报错且只起两次进程；session/load 也支持连接重试', async (t) => {
  const fxFail = await makeFixture(t, 'new-fail-always');
  await assert.rejects(
    connect(
      { command: fxFail.command, cwd: fxFail.dir, grace: 20, timeout: 2000 },
      { sessionParams: { cwd: fxFail.dir, mcpServers: [] }, retries: 1, retryDelay: 40 }
    ),
    /Agent 请求失败/
  );
  assert.equal(fxFail.readState().spawns, 2);

  const fxLoad = await makeFixture(t, 'new-fail-once');
  const conn = await connect(
    { command: fxLoad.command, cwd: fxLoad.dir, grace: 20, timeout: 2000 },
    { sessionParams: { cwd: fxLoad.dir, mcpServers: [] }, sessionId: 'sess-load-1', mode: 'load', retries: 1, retryDelay: 40 }
  );
  t.after(() => conn.client.close().catch(() => { /* 已关闭 */ }));
  assert.equal(conn.attempts, 2);
  assert.equal(conn.session.sessionId, 'sess-load-1');
  assert.equal(fxLoad.readState().calls.filter((c) => c.method === 'session/load').length, 2);
});

test('A6.1：连接阶段卡住不回也算失败——initialize 卡住重起一次能正常对话；建 / 续会话一直卡住两次超时后报错，不等请求的长超时', async (t) => {
  const fx = await makeFixture(t, 'init-hang-once');
  const t0 = Date.now();
  const conn = await connect(
    { command: fx.command, cwd: fx.dir, grace: 20, timeout: 60000 },
    { sessionParams: { cwd: fx.dir, mcpServers: [] }, retries: 1, retryDelay: 40, initTimeout: 3000, sessionTimeout: 5000 }
  );
  t.after(() => conn.client.close().catch(() => { /* 已关闭 */ }));
  assert.equal(conn.attempts, 2);
  assert.ok(Date.now() - t0 < 20000, '按连接超时重试，不等 60 秒的请求超时');
  const r = await conn.client.prompt(conn.session.sessionId, '你好');
  assert.equal(r.stopReason, 'end_turn');
  assert.equal(fx.readState().spawns, 2);

  for (const [mode, sid, what] of [['new', '', 'session/new'], ['resume', 'sess-old', 'session/resume']]) {
    const fxHang = await makeFixture(t, 'new-hang-always');
    const t1 = Date.now();
    await assert.rejects(
      connect(
        { command: fxHang.command, cwd: fxHang.dir, grace: 20, timeout: 60000 },
        { sessionParams: { cwd: fxHang.dir, mcpServers: [] }, sessionId: sid, mode, retries: 1, retryDelay: 40, initTimeout: 5000, sessionTimeout: 500 }
      ),
      new RegExp('ACP 连接超时（' + what + '）')
    );
    assert.ok(Date.now() - t1 < 20000, what);
    const st = fxHang.readState();
    assert.equal(st.spawns, 2, what + '：只起两次进程');
    assert.equal(st.calls.filter((c) => c.method === what).length, 2, what);
  }
});

test('A6.1：prompt 失败绝不自动重发', async (t) => {
  const fx = await makeFixture(t, 'prompt-fail');
  const conn = await connect(
    { command: fx.command, cwd: fx.dir, grace: 20, timeout: 2000 },
    { sessionParams: { cwd: fx.dir, mcpServers: [] }, retries: 1, retryDelay: 40 }
  );
  t.after(() => conn.client.close().catch(() => { /* 已关闭 */ }));
  assert.equal(conn.attempts, 1);
  await assert.rejects(conn.client.prompt(conn.session.sessionId, '只发一次'), /Agent 请求失败/);
  const st = fx.readState();
  assert.equal(st.spawns, 1);
  assert.equal(st.calls.filter((c) => c.method === 'session/prompt').length, 1);
});

test('A6.1：flow-chat-agy 和 code-session 反重力路径都受益于连接重试，且主控权限超时自动拒不变', async (t) => {
  const tmp = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), 'acp-rel-int-')));
  tmpDirs.push(tmp);
  const home = path.join(tmp, 'home');
  const conf = path.join(home, 'conf');
  const proj = path.join(home, 'proj');
  const agySlot = path.join(home, '.agy-homes', 'one');
  for (const d of [home, conf, proj, agySlot]) fs.mkdirSync(d, { recursive: true });

  // 1) flow-chat-agy：第一次 initialize 失败，第二次成功对话
  const fxChat = await makeFixture(t, 'init-fail-once');
  const chat = flowChat({
    HOME: home, CONF_DIR: conf, NAME_RE: /^[\w-]+$/, getCfg: () => ({}),
    accounts: { select: async () => ({ slot: 'one' }), finish: async () => {} },
    local: { env: { VPSC_LOCAL_CONTROL: '1', VPSC_CONF_DIR: conf }, dirs: () => [proj] },
    agy: { bin: 'fake-agy', cleanUpdater: () => {}, loggedIn: () => true, retryDelay: 30 },
    spawn(_cmd, _args, opts) {
      return cp.spawn(fxChat.command.cmd, fxChat.command.args, opts);
    },
  });
  const [st1, c1] = await chat.handle('/flow/chat', 'POST', null, async () => ({ action: 'send', master: AGY_ID, cwd: proj, slot: 'one', text: '重试测试' }));
  assert.equal(st1, 200, c1.error);
  const finalChat = await waitFor(async () => {
    const [, d] = await chat.handle('/flow/chat', 'GET', new URLSearchParams({ id: c1.id }));
    return !d.running ? d : null;
  }, { timeout: 8000, step: 25, message: '等待 flow-chat-agy 对话结束超时' });
  assert.ok(finalChat && finalChat.msgs.some((m) => m.role === 'assistant' && /正常完成/.test(m.text)));
  assert.equal(fxChat.readState().spawns, 2);

  // 2) code-session 反重力路径：第一次 initialize 失败，第二次成功对话
  const fxCode = await makeFixture(t, 'init-fail-once');
  const code = createCodeSession({
    HOME: home, CONF_DIR: conf,
    local: { env: { VPSC_LOCAL_CONTROL: '1', VPSC_CONF_DIR: conf }, dirs: () => [proj] },
    bins: { agy: fxCode.command },
    cliCaps: { agy: { available: true, availableModes: ['default', 'accept-edits', 'auto', 'plan'], supportsAuto: true, supportsTurbo: false } },
    acpRetryDelay: 30,
  });
  t.after(() => code.close());
  const [cs, created] = await code.handle('/flow/code/session', 'POST', new URLSearchParams(), async () => ({
    action: 'send', executor: 'agy', cwd: proj, text: 'Code 重试测试',
  }), 'console');
  assert.equal(cs, 200, created.error);
  const finalCode = await waitFor(async () => {
    const [, d] = await code.handle('/flow/code/session', 'GET', new URLSearchParams({ id: created.id }), null, 'console');
    return !d.running ? d : null;
  }, { timeout: 8000, step: 25, message: '等待 code-session 反重力对话结束超时' });
  assert.ok(finalCode && finalCode.msgs.some((m) => m.role === 'assistant' && /正常完成/.test(m.text)));
  assert.equal(fxCode.readState().spawns, 2);
});
