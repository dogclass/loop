'use strict';
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = fs.promises;
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const { EventEmitter } = require('node:events');
const flowChat = require('../flow-chat.js');
const { ID: AGY_ID } = require('../flow-chat-agy.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function rmDir(dir) {
  await fsp.rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
}
// 临时目录等整个文件跑完再删（t.after 按注册顺序跑，目录会先于关进程被删，Windows 上 EBUSY）
const tmpDirs = [];
after(async () => { for (const d of tmpDirs) await fsp.rm(d, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 }).catch(() => { /* 尽力清理 */ }); });

const FAKE_AGY_EFFORT_SCRIPT = `'use strict';
const fs = require('node:fs');
const readline = require('node:readline');
const [traceFile] = process.argv.slice(2);
const write = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let sid = 'agy-eff-1';
let curModel = 'gemini-default';

readline.createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  fs.appendFileSync(traceFile, line + '\\n');
  const { id, method, params } = msg;
  if (method === 'initialize') {
    write({ jsonrpc: '2.0', id, result: { protocolVersion: 1, agentInfo: { name: 'fake-agy', version: '1.5.27' } } });
  } else if (method === 'session/new' || method === 'session/resume') {
    sid = params?.sessionId || sid;
    write({ jsonrpc: '2.0', id, result: { sessionId: sid, models: { currentModelId: curModel } } });
  } else if (method === 'session/set_model') {
    curModel = params.modelId;
    write({ jsonrpc: '2.0', id, result: {} });
  } else if (method === 'session/set_config_option') {
    if (curModel === 'gemini-4-neon' && params.configId === 'thought_level' && params.value === 'max') {
      write({ jsonrpc: '2.0', id, error: { code: -32602, message: 'unsupported thought_level max' } });
    } else {
      write({ jsonrpc: '2.0', id, result: {} });
    }
  } else if (method === 'session/prompt') {
    write({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '收到，已完成。' } } },
    });
    write({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
  }
});
`;

function claudeHarness(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'chat-eff-cl-')));
  tmpDirs.push(dir);
  const home = path.join(dir, 'home');
  const conf = path.join(dir, 'conf');
  const proj = path.join(dir, 'proj');
  for (const d of [home, path.join(conf, 'flow'), proj]) fs.mkdirSync(d, { recursive: true });
  const runs = [];
  const spawn = (bin, args, opts) => {
    const p = new EventEmitter();
    p.stdout = new EventEmitter();
    p.stderr = new EventEmitter();
    p.kill = () => {};
    p.pid = 0;
    runs.push({ bin, args, opts, p });
    setImmediate(() => {
      p.stdout.emit('data', JSON.stringify({ type: 'system', subtype: 'init', session_id: 'cl-sid-1', model: 'claude-opus-4-6' }) + '\n');
      p.stdout.emit('data', JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '好的。' }] } }) + '\n');
      p.stdout.emit('data', JSON.stringify({ type: 'result', session_id: 'cl-sid-1', result: '好的。', is_error: false }) + '\n');
      p.emit('exit', 0);
    });
    return p;
  };
  const chat = flowChat({
    HOME: home, CONF_DIR: conf, NAME_RE: /^[\w-]+$/, spawn, bin: 'fake-claude',
    getCfg: () => ({ chatAuto: false }),
    local: { env: { VPSC_LOCAL_CONTROL: '1', VPSC_CONF_DIR: conf }, dirs: () => [proj] },
  });
  const post = (b) => chat.handle('/flow/chat', 'POST', new URLSearchParams(), async () => b, 'console');
  const get = async (id) => (await chat.handle('/flow/chat', 'GET', new URLSearchParams({ id }), null, 'console'))[1];
  const waitDone = async (id) => {
    const end = Date.now() + 5000;
    while (Date.now() < end) {
      const d = await get(id);
      if (!d.running) return d;
      await sleep(15);
    }
    assert.fail('等待 Claude 轮次超时');
  };
  return { chat, runs, post, get, waitDone, proj };
}

test('A7：Claude 主控参数带 --effort，续发沿用 / 更新、set 换值、清空回默认，非法值 400', async (t) => {
  const h = claudeHarness(t);

  // 非法值 400 并说明可用几档
  const [badCode, badRes] = await h.post({ action: 'send', cwd: h.proj, text: '试错', effort: 'turbo-ultra' });
  assert.equal(badCode, 400);
  assert.match(badRes.error, /low.*medium.*high.*xhigh.*max/);
  assert.equal(h.runs.length, 0);

  // 1) 新建带 effort=high
  const [c1, b1] = await h.post({ action: 'send', cwd: h.proj, text: '第一轮', effort: 'high' });
  assert.equal(c1, 200, b1.error);
  assert.equal(b1.effort, 'high');
  await h.waitDone(b1.id);
  const idx1 = h.runs[0].args.indexOf('--effort');
  assert.ok(idx1 >= 0);
  assert.equal(h.runs[0].args[idx1 + 1], 'high');

  // 2) 续发不带 effort -> 沿用 high
  const [c2, b2] = await h.post({ action: 'send', id: b1.id, text: '第二轮' });
  assert.equal(c2, 200, b2.error);
  assert.equal(b2.effort, 'high');
  await h.waitDone(b1.id);
  assert.equal(h.runs[1].args[h.runs[1].args.indexOf('--effort') + 1], 'high');

  // 3) set 修改 effort -> xhigh，随后续发生效
  const [cs, bs] = await h.post({ action: 'set', id: b1.id, effort: 'xhigh' });
  assert.equal(cs, 200, bs.error);
  assert.equal(bs.effort, 'xhigh');
  const [c3] = await h.post({ action: 'send', id: b1.id, text: '第三轮' });
  assert.equal(c3, 200);
  await h.waitDone(b1.id);
  assert.equal(h.runs[2].args[h.runs[2].args.indexOf('--effort') + 1], 'xhigh');

  // 4) set 非法值 400 且不覆盖原值
  const [csBad, bsBad] = await h.post({ action: 'set', id: b1.id, effort: 'invalid' });
  assert.equal(csBad, 400);
  assert.match(bsBad.error, /low.*max/);
  assert.equal((await h.get(b1.id)).effort, 'xhigh');

  // 5) 续发带 effort='' 清空回模型默认 -> 不传 --effort
  const [c4, b4] = await h.post({ action: 'send', id: b1.id, text: '第四轮', effort: '' });
  assert.equal(c4, 200, b4.error);
  assert.equal(b4.effort, '');
  await h.waitDone(b1.id);
  assert.equal(h.runs[3].args.includes('--effort'), false);
});

test('A7：反重力主控先 set_model 后 set_config_option(thought_level)，设不上给提示且照常完成，非法值 400', async (t) => {
  const dir = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), 'chat-eff-agy-')));
  tmpDirs.push(dir);
  const home = path.join(dir, 'home');
  const conf = path.join(home, 'conf');
  const proj = path.join(home, 'proj');
  const slotHome = path.join(home, '.agy-homes', 'one');
  for (const d of [home, conf, proj, slotHome]) fs.mkdirSync(d, { recursive: true });
  const script = path.join(dir, 'fake-agy-eff.js');
  await fsp.writeFile(script, FAKE_AGY_EFFORT_SCRIPT, 'utf8');

  const traces = [];
  const chat = flowChat({
    HOME: home, CONF_DIR: conf, NAME_RE: /^[\w-]+$/, getCfg: () => ({}),
    accounts: { select: async () => ({ slot: 'one' }), finish: async () => {} },
    local: { env: { VPSC_LOCAL_CONTROL: '1', VPSC_CONF_DIR: conf }, dirs: () => [proj] },
    agy: { bin: 'fake-agy', cleanUpdater: () => {}, loggedIn: () => true, retryDelay: 20 },
    spawn(_cmd, _args, opts) {
      const traceFile = path.join(dir, 'trace-' + traces.length + '.ndjson');
      traces.push(traceFile);
      return cp.spawn(process.execPath, [script, traceFile], opts);
    },
  });
  const post = (b) => chat.handle('/flow/chat', 'POST', new URLSearchParams(), async () => b, 'console');
  const get = async (id) => (await chat.handle('/flow/chat', 'GET', new URLSearchParams({ id }), null, 'console'))[1];
  const waitDone = async (id) => {
    const end = Date.now() + 8000;
    while (Date.now() < end) {
      const d = await get(id);
      if (!d.running) return d;
      await sleep(20);
    }
    assert.fail('等待反重力轮次超时');
  };
  const readTrace = (i) => fs.readFileSync(traces[i], 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);

  // 非法值 400
  const [badCode, badRes] = await post({ action: 'send', master: AGY_ID, cwd: proj, slot: 'one', text: '坏强度', effort: 'extreme' });
  assert.equal(badCode, 400);
  assert.match(badRes.error, /low.*medium.*high.*xhigh.*max/);
  assert.equal(traces.length, 0);

  // 1) 同时指定 model 和 effort：先 session/set_model 后 session/set_config_option(thought_level) 再 session/prompt
  const [s1, c1] = await post({ action: 'send', master: AGY_ID, cwd: proj, slot: 'one', text: '第一轮', model: 'gemini-4-neon', effort: 'xhigh' });
  assert.equal(s1, 200, c1.error);
  assert.equal(c1.effort, 'xhigh');
  const d1 = await waitDone(c1.id);
  assert.equal(d1.effort, 'xhigh');
  assert.ok(d1.msgs.some((m) => m.role === 'assistant' && /已完成/.test(m.text)));
  const t0 = readTrace(0);
  const methods0 = t0.map((m) => m.method);
  assert.deepEqual(methods0, ['initialize', 'session/new', 'session/set_model', 'session/set_config_option', 'session/prompt']);
  assert.deepEqual(t0[2].params, { sessionId: d1.sid, modelId: 'gemini-4-neon' });
  assert.deepEqual(t0[3].params, { sessionId: d1.sid, configId: 'thought_level', value: 'xhigh' });

  // 2) set 改为 max（gemini-4-neon 不支持 max，返回 -32602）：对话有系统提示且这一轮照常完成
  const [ss, bs] = await post({ action: 'set', id: c1.id, effort: 'max' });
  assert.equal(ss, 200, bs.error);
  assert.equal(bs.effort, 'max');
  const [s2] = await post({ action: 'send', id: c1.id, text: '第二轮' });
  assert.equal(s2, 200);
  const d2 = await waitDone(c1.id);
  assert.ok(d2.msgs.some((m) => m.role === 'sys' && /不支持思考强度.*max/.test(m.text)), JSON.stringify(d2.msgs));
  assert.ok(d2.msgs.filter((m) => m.role === 'assistant').length >= 2, '设不上思考强度不该打断本轮回复');
  const t1 = readTrace(1);
  const idxModel = t1.findIndex((m) => m.method === 'session/set_model');
  const idxCfg = t1.findIndex((m) => m.method === 'session/set_config_option');
  const idxPrompt = t1.findIndex((m) => m.method === 'session/prompt');
  assert.ok(idxModel >= 0 && idxCfg > idxModel && idxPrompt > idxCfg, '顺序必须是 set_model -> set_config_option -> prompt');
});
