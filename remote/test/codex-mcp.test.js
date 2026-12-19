'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { TOOLS } = require('../codex-mcp.js');

const SCRIPT = path.join(__dirname, '..', 'codex-mcp.js');
const SID = '11111111-2222-3333-4444-555555555555';

// 替身 codex：记下参数和环境，按 prompt 决定成功（吐 --json 事件流）还是没登录失败
const FAKE_CODEX = `#!/usr/bin/env node
const fs = require('fs'), a = process.argv.slice(2);
fs.writeFileSync(require('path').join(process.env.HOME, 'codex-args.json'), JSON.stringify({ a, cwd: process.cwd(), codexHome: process.env.CODEX_HOME || '', noColor: process.env.NO_COLOR }));
const prompt = a[a.length - 1];
if (prompt === 'fail') { process.stderr.write('Error: not logged in\\n'); process.exit(1); }
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
out({ type: 'thread.started', thread_id: '${SID}' });
out({ type: 'item.completed', item: { type: 'command_execution' } });
out({ type: 'item.completed', item: { type: 'file_change', changes: [{ path: 'a.js' }, { path: 'b.js' }, { path: 'a.js' }] } });
out({ type: 'item.completed', item: { type: 'agent_message', text: '第一条' } });
process.stdout.write('不是 JSON 的一行\\n');
out({ type: 'item.completed', item: { type: 'agent_message', text: '做完了' } });
process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, cached_input_tokens: 4, output_tokens: 3 } }));
`;

// 收尾先关桥进程（它的工作目录在临时目录里，Windows 上开着删不掉），再删目录
const closers = new WeakMap();
function setupHome(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-codex-mcp-'));
  closers.set(t, []);
  t.after(async () => {
    for (const close of closers.get(t)) await close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  });
  const home = fs.realpathSync.native(tmp);
  const bin = path.join(home, '.local', 'bin', 'codex');
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, FAKE_CODEX, { mode: 0o755 });
  return home;
}
// 真起桥进程（家目录 = 临时目录），按 id 等回复；进程意外退出时所有等待立即失败
function bridge(t, home) {
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  delete env.CODEX_HOME;
  const p = spawn(process.execPath, [SCRIPT], { cwd: home, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const waiting = new Map();
  let buf = '', n = 0, stderr = '';
  p.stderr.on('data', (d) => { stderr += d; });
  p.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
      const w = waiting.get(m.id);
      if (w) { waiting.delete(m.id); w.resolve(m); }
    }
  });
  const exited = new Promise((resolve) => p.on('close', (code) => {
    for (const w of waiting.values()) w.reject(new Error('桥进程退出了（' + code + '）：' + stderr));
    resolve(code);
  }));
  closers.get(t).push(async () => { p.stdin.end(); await exited; });
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const id = ++n;
    waiting.set(id, { resolve, reject });
    p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) }) + '\n');
  });
  return { rpc, raw: (s) => p.stdin.write(s), exited };
}
const call = (b, args) => b.rpc('tools/call', { name: 'codex', arguments: args });

test('require 进来不启动 stdio 服务，只导出工具定义', () => {
  assert.equal(process.stdin.listenerCount('data'), 0);
  assert.deepEqual(TOOLS.map((x) => x.name), ['codex']);
  assert.deepEqual(TOOLS[0].inputSchema.required, ['prompt']);
});

test('握手、ping、空列表、未知方法和未知工具按 JSON-RPC 回复；坏行和非对象消息不影响后续', async (t) => {
  const b = bridge(t, setupHome(t));
  const init = await b.rpc('initialize', { protocolVersion: '2024-11-05' });
  assert.deepEqual(init.result, { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'vpsc-codex', version: '1.0.0' } });
  assert.deepEqual((await b.rpc('ping')).result, {});
  assert.deepEqual((await b.rpc('resources/list')).result, { resources: [] });
  assert.deepEqual((await b.rpc('prompts/list')).result, { prompts: [] });
  assert.deepEqual((await b.rpc('nope')).error, { code: -32601, message: 'Method not found: nope' });
  assert.equal((await b.rpc('tools/call', { name: 'other' })).error.code, -32602);
  // 坏行、空行、null、数字、params 为 null 的取消通知：都不能把桥弄崩
  b.raw('不是 JSON\n\nnull\n5\n{"jsonrpc":"2.0","method":"notifications/cancelled","params":null}\n{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  assert.deepEqual((await b.rpc('ping')).result, {}, '坏消息之后还能正常回复');
  assert.equal((await b.rpc('initialize', null)).result.protocolVersion, '2025-06-18');
});

test('tools/list 把当前 Codex 账号的可选模型写进 model 参数说明', async (t) => {
  const home = setupHome(t);
  const models = (slug) => JSON.stringify({ models: [
    { slug, visibility: 'list', description: '快', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }] },
    { slug: 'hidden', visibility: 'hide' }] });
  fs.mkdirSync(path.join(home, '.codex'));
  fs.writeFileSync(path.join(home, '.codex', 'models_cache.json'), models('gpt-default'));
  const b = bridge(t, home);
  const desc = async () => (await b.rpc('tools/list')).result.tools[0].inputSchema.properties.model.description;
  assert.match(await desc(), /可选：gpt-default（快；强度 low\/high）$/);
  assert.doesNotMatch(await desc(), /hidden/);
  // 控制台切到另一个 Codex 账号：读那个账号目录里的模型
  fs.mkdirSync(path.join(home, '.codex-acc'));
  fs.writeFileSync(path.join(home, '.codex-acc', 'models_cache.json'), models('gpt-acc'));
  fs.mkdirSync(path.join(home, '.config', 'vpsc'), { recursive: true });
  fs.writeFileSync(path.join(home, '.config', 'vpsc', 'codex-account'), 'acc\n');
  assert.match(await desc(), /gpt-acc/);
  // 缓存坏了：退回不带模型列表的原始说明
  fs.writeFileSync(path.join(home, '.codex-acc', 'models_cache.json'), '{坏');
  assert.equal(await desc(), TOOLS[0].inputSchema.properties.model.description);
});

test('参数不对时不起 codex，直接回 isError', async (t) => {
  const home = setupHome(t);
  const b = bridge(t, home);
  const text = async (args) => { const r = (await call(b, args)).result; assert.equal(r.isError, true); return r.content[0].text; };
  assert.equal(await text({ prompt: '  ' }), 'prompt 不能为空');
  assert.match(await text({ prompt: 'x', cwd: path.join(home, '没有') }), /工作目录不存在/);
  assert.match(await text({ prompt: 'x', cwd: path.dirname(home) }), /工作目录要在主目录里/);
  fs.writeFileSync(path.join(home, 'f.txt'), '');
  assert.match(await text({ prompt: 'x', cwd: path.join(home, 'f.txt') }), /主目录里|不是文件夹/);
  assert.equal(await text({ prompt: 'x', model: 'a b' }), '模型名不对');
  assert.equal(await text({ prompt: 'x', effort: 'HIGH;rm' }), '推理强度不对');
  assert.equal(await text({ prompt: 'x', session_id: 'abc' }), 'session_id 不对');
  assert.ok(!fs.existsSync(path.join(home, 'codex-args.json')), '一次都没起 codex');
});

test('跑 codex exec：汇总最后一条回复、改过的文件、命令数、会话号和用量；失败时带出错尾巴和登录提示', async (t) => {
  const home = setupHome(t);
  fs.mkdirSync(path.join(home, '.codex-acc'));
  fs.mkdirSync(path.join(home, '.config', 'vpsc'), { recursive: true });
  fs.writeFileSync(path.join(home, '.config', 'vpsc', 'codex-account'), 'acc');
  const b = bridge(t, home);
  const r = (await call(b, { prompt: '审查一下', sandbox: 'workspace-write', model: 'gpt-5.1', effort: 'high' })).result;
  if (process.platform === 'win32') {
    // Windows 上 ~/.local/bin/codex 这种无扩展名脚本起不来：桥只在 VPS（Linux）上用，这里核对起不来时如实报错
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /^启动 codex 失败：/);
    return;
  }
  assert.equal(r.isError, false);
  const [answer, meta] = r.content[0].text.split('\n\n---\n');
  assert.equal(answer, '做完了');
  assert.deepEqual(meta.split('\n'), ['改过的文件：a.js、b.js', '执行了 1 条命令', 'session_id: ' + SID, 'tokens: 输入 10（缓存 4）/ 输出 3']);
  const got = JSON.parse(fs.readFileSync(path.join(home, 'codex-args.json'), 'utf8'));
  assert.deepEqual(got.a, ['exec', '--json', '--skip-git-repo-check', '-c', 'sandbox_mode="workspace-write"', '-m', 'gpt-5.1',
    '-c', 'model_reasoning_effort="high"', '-C', home, '审查一下']);
  assert.deepEqual([got.cwd, got.codexHome, got.noColor], [home, path.join(home, '.codex-acc'), '1']);

  // 接着上一轮：exec resume，默认只读
  await call(b, { prompt: '继续', session_id: SID });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, 'codex-args.json'), 'utf8')).a,
    ['exec', 'resume', '--json', '--skip-git-repo-check', '-c', 'sandbox_mode="read-only"', SID, '继续']);

  const f = (await call(b, { prompt: 'fail' })).result;
  assert.equal(f.isError, true);
  assert.match(f.content[0].text, /^（Codex 没有给出回复）\n\n---\n出错：退出码 1\nError: not logged in\n提示：VPS 上的 Codex 可能没登录/);
});
