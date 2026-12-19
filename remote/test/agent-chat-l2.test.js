'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');
const vm = require('node:vm');

const flowChat = require('../flow-chat.js');
const cloudAccount = require('../cloud-account.js');
const platform = require('../platform/index.js');

function loadAgent(mocks, env) {
  const file = require.resolve('../agent.js');
  const real = createRequire(file);
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), {
    require: id => (Object.hasOwn(mocks, id) ? mocks[id] : real(id)),
    __dirname: path.dirname(file),
    console, URL, Buffer, setTimeout, clearTimeout, setInterval,
    process: { ...process, env, pid: process.pid, once() {}, on() {} },
  }, { filename: file });
}

test('L2-07：listCmds 拒绝目录穿越 slot、校验 realpath 仍在 HOME 下，修正 SKILL name 正则', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-l207-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const conf = path.join(root, 'conf');
  const outside = path.join(root, 'outside');
  fs.mkdirSync(path.join(home, '.claude-work', 'commands'), { recursive: true });
  fs.mkdirSync(path.join(home, '.claude-work', 'skills', 's1'), { recursive: true });
  fs.mkdirSync(path.join(home, '.claude-work', 'skills', 's2'), { recursive: true });
  fs.mkdirSync(path.join(home, '.claude-2', 'commands'), { recursive: true });
  fs.mkdirSync(path.join(outside, 'commands'), { recursive: true });
  fs.mkdirSync(conf, { recursive: true });

  fs.writeFileSync(path.join(home, '.claude-work', 'commands', 'hello.md'), '# hello command\n');
  fs.writeFileSync(path.join(home, '.claude-work', 'skills', 's1', 'SKILL.md'), '---\nname:   my-cmd\ndescription: demo skill\n---\nbody\n');
  fs.writeFileSync(path.join(home, '.claude-work', 'skills', 's2', 'SKILL.md'), '---\ndescription: no name field\n---\nbody\n');
  fs.writeFileSync(path.join(home, '.claude-2', 'commands', 'num.md'), '# numeric slot\n');
  fs.writeFileSync(path.join(outside, 'commands', 'leak.md'), '# secret\n');
  fs.symlinkSync(outside, path.join(home, '.claude-escape'), 'junction');

  const chat = flowChat({
    HOME: home, CONF_DIR: conf, NAME_RE: /^[A-Za-z0-9_-]{1,32}$/,
    getCfg: () => ({}),
  });

  // 正例：非法 slot 与指向 HOME 外的符号链接均被拒
  for (const bad of ['../x', 'a/b', '..\\x', 'x/../../etc', 'escape']) {
    const [code, body] = await chat.handle('/flow/chat-cmds', 'GET', new URLSearchParams({ slot: bad }), async () => ({}));
    assert.equal(code, 400, bad + ' 应被拒绝');
    assert.ok(body.error);
  }

  // 正例：frontmatter `name:   my-cmd` 正确解析为 `my-cmd`；反例：合法 slot 正常列出，缺 name 回退目录名
  const [ok1, res1] = await chat.handle('/flow/chat-cmds', 'GET', new URLSearchParams({ slot: 'work' }), async () => ({}));
  assert.equal(ok1, 200);
  const names1 = res1.list.map(x => x.name);
  assert.ok(names1.includes('hello'), '应列出普通命令');
  assert.ok(names1.includes('my-cmd'), 'frontmatter name 应解析为 my-cmd');
  assert.ok(names1.includes('s2'), '缺少 name 字段时应回退到目录名');

  const [ok2, res2] = await chat.handle('/flow/chat-cmds', 'GET', new URLSearchParams({ slot: '2' }), async () => ({}));
  assert.equal(ok2, 200);
  assert.deepEqual(res2.list.map(x => x.name), ['num']);
});

test('L2-08：flowChat 三层遮蔽在飞书未配置时也能遮 TOKEN/MCP_TOKEN 与私钥块，配飞书时叠加生效', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-l208-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  let capturedChatOpts = null;
  let feishuRedactImpl = null;
  const noopFlow = () => ({
    handle: async () => null, nodes: { describe: () => ({ projects: [] }), list: () => [] },
    cfg: () => ({ defaultNode: 'n' }), accounts: {}, usage: {}, ledger: {}, size: {},
    learnChat: () => {}, markAuth: () => {}, authOk: () => true,
    setChatStats() {}, setChatInspect() {}, setChatCompact() {}, setChatDiag() {},
  });
  const serverStub = () => ({ on() {}, listen() {}, keepAliveTimeout: 0, headersTimeout: 0, requestTimeout: 0 });
  loadAgent({
    os: { ...os, homedir: () => dir },
    http: { ...http, createServer: serverStub },
    './gate.js': { loadKey: () => Buffer.alloc(32), services: [], createGate: serverStub, browserConnect() {} },
    './flow.js': noopFlow,
    './flow-chat.js': (opts) => { capturedChatOpts = opts; return { handle: async () => null, pickStats: () => ({}) }; },
    './feishu-app.js': () => ({ start() {}, redact: (s) => (feishuRedactImpl ? feishuRedactImpl(s) : s) }),
    './workbench.js': () => ({}),
    './notify.js': () => ({ events: { on() {} } }),
    './push.js': () => ({}),
    './sessions.js': () => ({}),
    './shadow.js': () => ({}),
    './ai.js': () => ({ list: async () => ({ accounts: [] }), cleanAccountTrash() {} }),
    './ops.js': () => async () => null,
  }, { ...process.env, VPSC_CONF_DIR: dir, VPSC_LOCAL_CONTROL: '0', VPSC_EDITION: 'personal', VPSC_AGENT_PORT: '19002' });

  assert.ok(capturedChatOpts && typeof capturedChatOpts.redact === 'function');
  const tok = fs.readFileSync(path.join(dir, 'token'), 'utf8').trim();
  const mcpTok = fs.readFileSync(path.join(dir, 'flow-mcp.token'), 'utf8').trim();

  // 正例：飞书未配置时，TOKEN、MCP_TOKEN 和 OPENSSH PRIVATE KEY 块全部被遮蔽
  const sample = `token=${tok} mcp=${mcpTok}\n-----BEGIN OPENSSH PRIVATE KEY-----\nsecret-body\n-----END OPENSSH PRIVATE KEY-----\nplain-ok`;
  const redacted = capturedChatOpts.redact(sample);
  assert.ok(!redacted.includes(tok), 'TOKEN 原文必须被遮蔽');
  assert.ok(!redacted.includes(mcpTok), 'MCP_TOKEN 原文必须被遮蔽');
  assert.ok(!redacted.includes('secret-body'), '私钥块必须被遮蔽');
  assert.ok(redacted.includes('plain-ok'), '普通文本应保留');

  // 反例：普通文本原样保留；配置飞书后飞书遮蔽继续叠加生效
  assert.equal(capturedChatOpts.redact('hello world 普通文本'), 'hello world 普通文本');
  feishuRedactImpl = (s) => s.replace('feishu-secret', '[飞书已打码]');
  assert.equal(capturedChatOpts.redact(`hi feishu-secret ${tok}`), 'hi [飞书已打码] [已打码]');
});

test('L2-09：boardSecret 动态包含 cloud token 与 relay token，更新后立即生效，无云账号时不报错', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-l209-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  let capturedBoardSecret = null;
  const serverStub = () => ({ on() {}, listen() {}, keepAliveTimeout: 0, headersTimeout: 0, requestTimeout: 0 });
  loadAgent({
    os: { ...os, homedir: () => dir },
    http: { ...http, createServer: serverStub },
    './gate.js': { loadKey: () => Buffer.alloc(32), services: [], createGate: serverStub, browserConnect() {} },
    './flow.js': (opts) => {
      capturedBoardSecret = opts.boardSecret;
      return {
        handle: async () => null, nodes: { describe: () => ({ projects: [] }), list: () => [] },
        cfg: () => ({ defaultNode: 'n' }), accounts: {}, usage: {}, ledger: {}, size: {},
        learnChat: () => {}, markAuth: () => {}, authOk: () => true,
        setChatStats() {}, setChatInspect() {}, setChatCompact() {}, setChatDiag() {},
      };
    },
    './flow-chat.js': () => ({ handle: async () => null, pickStats: () => ({}) }),
    './feishu-app.js': () => ({ start() {}, redact: s => s }),
    './workbench.js': () => ({}),
    './notify.js': () => ({ events: { on() {} } }),
    './push.js': () => ({}),
    './sessions.js': () => ({}),
    './shadow.js': () => ({}),
    './ai.js': () => ({ list: async () => ({ accounts: [] }), cleanAccountTrash() {} }),
    './ops.js': () => async () => null,
  }, { ...process.env, VPSC_CONF_DIR: dir, VPSC_LOCAL_CONTROL: '1', VPSC_EDITION: 'loop', VPSC_AGENT_PORT: '19003' });

  assert.equal(typeof capturedBoardSecret, 'function');

  // 反例：尚未配置云账号时不报错，普通文本返回 false
  assert.equal(capturedBoardSecret('普通信号正文'), false);

  // 写入云端设备令牌与中继令牌并启动 cloudAccount，模拟动态更新
  const tok1 = 'devtok_v1_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const relay1 = 'lr1_' + 'A'.repeat(43);
  platform.privateWrite(path.join(dir, 'cloud.json'), JSON.stringify({ email: 'u@example.com' }));
  platform.privateWrite(path.join(dir, 'cloud-device.token'), tok1);
  platform.privateWrite(path.join(dir, 'cloud-relay.token'), JSON.stringify({ base: cloudAccount.DEFAULT_BASE, token: relay1 }));
  cloudAccount({ dir, platform, autoPoll: false });

  assert.equal(capturedBoardSecret('泄漏了 ' + tok1), true, '当前 cloud token 应被 boardSecret 命中');

  // 未登录时使用访客 relay token
  fs.rmSync(path.join(dir, 'cloud-device.token'), { force: true });
  platform.privateWrite(path.join(dir, 'cloud.json'), JSON.stringify({}));
  cloudAccount({ dir, platform, autoPoll: false });
  assert.equal(capturedBoardSecret('泄漏了 ' + relay1), true, '当前 relay token 应被 boardSecret 命中');
  assert.equal(capturedBoardSecret('普通信号正文'), false);

  // 令牌更新后，新令牌立即被遮蔽
  const tok2 = 'devtok_v2_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  platform.privateWrite(path.join(dir, 'cloud.json'), JSON.stringify({ email: 'u@example.com' }));
  platform.privateWrite(path.join(dir, 'cloud-device.token'), tok2);
  cloudAccount({ dir, platform, autoPoll: false });
  assert.equal(capturedBoardSecret('更新后的令牌 ' + tok2), true, '更新后的新令牌必须立即被命中');
});
