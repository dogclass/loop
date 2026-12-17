'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path'), os = require('node:os'), fs = require('node:fs');
const { open, configuredAgents } = require('../acp-client.js');
const agent = path.join(__dirname, 'helpers/acp-agent.js');
function fixture(t, fixture, mode, options) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-rpc-')), trace = path.join(dir, 'trace');
  const client = open({ command: process.execPath, args: [agent, fixture, mode, trace], grace: 20, permissionTimeout: 30, timeout: 4000, ...options });
  t.after(async () => { await client.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { client, trace, read: () => fs.readFileSync(trace, 'utf8').trim().split('\n').map(JSON.parse) };
}
test('录音 new / resume / prompt、噪声计数、stderr 4KB 脱敏', async t => {
  const { client, read } = fixture(t, 'agy-plain-reply', 'noise', { redact: s => s.replace('private-marker', '[已打码]') });
  const init = await client.initialize();
  assert.equal(init.protocolVersion, 1);
  const { sessionId } = await client.newSession({ cwd: __dirname, mcpServers: [] });
  await client.resumeSession({ sessionId, cwd: __dirname, mcpServers: [] });
  const updates = [];
  const r = await client.prompt(sessionId, '问题', { onUpdate: u => updates.push(u.sessionUpdate) });
  assert.equal(r.stopReason, 'end_turn'); assert.ok(updates.includes('agent_message_chunk'));
  assert.deepEqual(read().map(m => m.method), ['initialize','session/new','session/resume','session/prompt']);
  assert.deepEqual(read()[0].params.clientCapabilities, { fs: { readTextFile: false, writeTextFile: false }, terminal: false });
  assert.equal(client.discarded, 1); assert.ok(Buffer.byteLength(client.stderr) <= 4096); assert.match(client.stderr, /已打码/);
});
test('反向调用拒绝未声明方法；回调选择、空选择、抛错、超时和无回调', async t => {
  for (const [how, callback] of [
    ['allow_once', (_, options) => options.find(o => o.kind === 'allow_once').optionId],
    ['cancelled', () => null], ['reject_once', () => { throw Error(); }], ['reject_once', () => new Promise(() => {})], ['reject_once', undefined],
  ]) {
    const { client, read } = fixture(t, 'agy-deny-edit-exec', 'reverse');
    await client.initialize();
    const { sessionId } = await client.newSession({ cwd: __dirname, mcpServers: [] });
    await client.prompt(sessionId, '测试', { onPermission: callback });
    assert.equal(read().find(e => e.id === 99).error.code, -32601);
    assert.equal(read().find(e => e.id === 100).error.code, -32601);
    const replies = read().filter(e => e.result?.outcome);
    assert.equal(replies.length, 2);
    const recording = fs.readFileSync(path.join(__dirname, 'fixtures/acp/agy-deny-edit-exec.ndjson'), 'utf8').trim().split('\n').map(JSON.parse);
    for (const m of replies) {
      const opts = recording.find(e => e.method === 'session/request_permission' && e.id === m.id).params.options;
      assert.deepEqual(m.result.outcome, how === 'cancelled' ? { outcome: how } : { outcome: 'selected', optionId: opts.find(o => o.kind === how).optionId });
    }
    await client.close();
  }
});
test('进程退出使全部挂起请求失败；超时和 close 杀树', async t => {
  const { client } = fixture(t, 'agy-plain-reply', 'exit');
  const r = await Promise.allSettled([client.initialize(), client.newSession({ cwd: __dirname, mcpServers: [] })]);
  assert.ok(r.every(x => x.status === 'rejected' && /进程退出（退出码 17）/.test(x.reason.message)));
  const calls = [];
  const h = fixture(t, 'agy-plain-reply', 'linger', { timeout: 1200, kill(pid) { calls.push(pid); require('../platform/index.js').killTree(pid); } });
  await h.client.initialize();
  const { sessionId } = await h.client.newSession({ cwd: __dirname, mcpServers: [] });
  await assert.rejects(h.client.prompt(sessionId, '超时'), /超时/);
  await h.client.close();
  assert.deepEqual(calls, [h.client.pid]);
});
test('额外 ACP Agent 默认关，只读配置中的绝对命令和字符串参数', () => {
  const row = { id: 'extra', name: 'Extra', command: process.execPath, args: ['acp'] };
  const config = { acpAgents: [row, row, { ...row, id: 'shell', command: 'sh' }, { ...row, id: 'agy' }, { ...row, id: 'bad', args: [1] }] };
  assert.deepEqual(configuredAgents(config, false), []);
  assert.deepEqual(configuredAgents(config, true), [row]);
});
test('close 后，先退出的 Agent 留下的子进程也停止写入', async t => {
  const spawn = (command, args, opts) => {
    assert.equal(opts.shell, false);
    assert.equal(opts.detached, process.platform !== 'win32');
    return require('child_process').spawn(command, args, opts);
  };
  const { client, trace } = fixture(t, 'agy-plain-reply', 'tree', { spawn, grace: 250 });
  await client.initialize();
  const heartbeat = trace + '.alive', wait = ms => new Promise(r => setTimeout(r, ms));
  const deadline = Date.now() + 5000;
  while (!fs.existsSync(heartbeat) && Date.now() < deadline) await wait(20);
  assert.ok(fs.existsSync(heartbeat));
  await client.close();
  const size = fs.statSync(heartbeat).size;
  await wait(150);
  assert.equal(fs.statSync(heartbeat).size, size);
});
