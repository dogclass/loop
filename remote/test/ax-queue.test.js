'use strict';
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = fs.promises;
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const flowChat = require('../flow-chat.js');
const createCodeSession = require('../code-session.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function rmDir(dir) {
  await fsp.rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
}
// 临时目录等整个文件跑完再删（t.after 按注册顺序跑，目录会先于关进程被删，Windows 上 EBUSY）
const tmpDirs = [];
after(async () => { for (const d of tmpDirs) await fsp.rm(d, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 }).catch(() => { /* 尽力清理 */ }); });
async function until(fn, msg = '等待超时') {
  const end = Date.now() + 8000;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await sleep(20);
  }
  assert.fail(msg);
}

// ============================================================================
// 主控对话（/flow/chat）草稿箱测试
// ============================================================================
function makeChatHarness(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ax-q-chat-')));
  tmpDirs.push(dir);
  const home = path.join(dir, 'home');
  const conf = path.join(dir, 'conf');
  const proj = path.join(dir, 'proj');
  for (const d of [home, path.join(conf, 'flow'), proj]) fs.mkdirSync(d, { recursive: true });
  const runs = [];
  const accountEvents = [];
  const ledgerEvents = [];
  const ctl = { noSlot: false };

  function spawn(_bin, args, opts) {
    const p = new EventEmitter();
    p.stdout = new EventEmitter();
    p.stderr = new EventEmitter();
    p.pid = undefined;
    let done = false;
    const finish = (code, replyText) => {
      if (done) return;
      done = true;
      if (code === 0) {
        p.stdout.emit('data', JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sid-chat-q', model: 'claude-sonnet-4-6' }) + '\n');
        p.stdout.emit('data', JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: replyText || '答复' }] } }) + '\n');
        p.stdout.emit('data', JSON.stringify({ type: 'result', session_id: 'sid-chat-q', result: replyText || '答复', is_error: false }) + '\n');
      }
      p.emit('exit', code);
    };
    p.kill = () => {
      setImmediate(() => finish(143, ''));
    };
    const promptText = args[args.indexOf('-p') + 1] || '';
    const entry = { args, opts, promptText, p, finish };
    runs.push(entry);
    return p;
  }

  function build() {
    return flowChat({
      HOME: home, CONF_DIR: conf, NAME_RE: /^[\w-]+$/, spawn, bin: 'fake-claude',
      getCfg: () => ({ chatAuto: false }),
      local: { env: { VPSC_LOCAL_CONTROL: '1', VPSC_CONF_DIR: conf }, dirs: () => [proj] },
      accounts: {
        select: async (job) => { accountEvents.push({ ev: 'select', id: job.id }); return ctl.noSlot ? { slot: '', reason: '账号都在忙' } : { slot: 'default', reason: 'test' }; },
        finish: async (job, ok) => { accountEvents.push({ ev: 'finish', id: job.id, ok }); },
      },
      ledger: { chat: (rec) => ledgerEvents.push(rec) },
    });
  }

  const chat = build();
  const post = (b, source = 'console') => chat.handle('/flow/chat', 'POST', new URLSearchParams(), async () => b, source);
  const get = async (id) => (await chat.handle('/flow/chat', 'GET', new URLSearchParams({ id }), null, 'console'))[1];
  return { dir, home, conf, proj, runs, accountEvents, ledgerEvents, ctl, chat, build, post, get };
}

test('A1 主控对话：调序、越界 400、取出（含附件与模型/强度）、来源 403、并发 expect 409', async (t) => {
  const h = makeChatHarness(t);
  const [c0, b0] = await h.post({ action: 'send', cwd: h.proj, text: '第 0 轮正在跑' });
  assert.equal(c0, 200, b0.error);
  assert.equal(b0.running, true);
  assert.equal(b0.queueHold, false);

  // 排队三条，带附件、model、effort、messageKey
  const [, q1] = await h.post({ action: 'send', id: b0.id, text: '条目A', messageKey: 'mk-A' });
  const [, q2] = await h.post({
    action: 'send', id: b0.id, text: '条目B', model: 'opus', effort: 'high',
    attachments: [{ name: 'spec.md', path: 'docs/spec.md', kind: 'file' }], messageKey: 'mk-B',
  });
  const [, q3] = await h.post({ action: 'send', id: b0.id, text: '条目C', messageKey: 'mk-C' });
  assert.deepEqual(q3.queue, ['条目A', '条目B', '条目C']);
  assert.equal(q3.queueItems.length, 3);

  // 非 console 来源 403
  for (const act of ['queue-move', 'queue-send', 'queue-take', 'queue-hold']) {
    const [sc] = await h.post({ action: act, id: b0.id, from: 0, to: 1, i: 0, on: true }, 'client');
    assert.equal(sc, 403, act + ' 必须拒绝非窗口来源');
    const [sf] = await h.post({ action: act, id: b0.id, from: 0, to: 1, i: 0, on: true }, 'feishu');
    assert.equal(sf, 403, act + ' 必须拒绝手机来源');
  }

  // 调序：把 2 (条目C) 移到 0，带 expect 校验
  const itemC = q3.queueItems[2];
  const [cm, bm] = await h.post({ action: 'queue-move', id: b0.id, from: 2, to: 0, expect: itemC.t });
  assert.equal(cm, 200, bm.error);
  assert.deepEqual(bm.queue, ['条目C', '条目A', '条目B']);

  // 越界 400
  assert.equal((await h.post({ action: 'queue-move', id: b0.id, from: -1, to: 0 }))[0], 400);
  assert.equal((await h.post({ action: 'queue-move', id: b0.id, from: 0, to: 9 }))[0], 400);
  assert.equal((await h.post({ action: 'queue-move', id: b0.id, from: 5, to: 0 }))[0], 400);

  // 并发 409：现在下标 0 是 条目C，用 条目A 的 messageKey 或过期 t 操作下标 0 必须报 409 且不改队列
  const itemA = q1.queueItems[0];
  assert.equal((await h.post({ action: 'queue-move', id: b0.id, from: 0, to: 1, expect: itemA.messageKey }))[0], 409);
  assert.equal((await h.post({ action: 'queue-take', id: b0.id, i: 0, expect: itemA.t }))[0], 409);
  assert.equal((await h.post({ action: 'queue-send', id: b0.id, i: 0, expect: 'mk-wrong' }))[0], 409);
  assert.equal((await h.post({ action: 'unqueue', id: b0.id, i: 0, expect: 'mk-wrong' }))[0], 409);
  assert.deepEqual((await h.get(b0.id)).queue, ['条目C', '条目A', '条目B']);

  // 取出下标 2（条目B）：带原文、附件引用、model、effort，并从队列移除
  const [ct, bt] = await h.post({ action: 'queue-take', id: b0.id, i: 2, expect: 'mk-B' });
  assert.equal(ct, 200, bt.error);
  assert.equal(bt.taken.text, '条目B');
  assert.equal(bt.text, '条目B');
  assert.equal(bt.taken.model, 'opus');
  assert.equal(bt.taken.effort, 'high');
  assert.deepEqual(bt.taken.attachments, [{ name: 'spec.md', path: 'docs/spec.md', kind: 'file' }]);
  assert.deepEqual(bt.queue, ['条目C', '条目A']);

  // 结束当前轮，先开手动模式避免自动出队干扰清理
  await h.post({ action: 'queue-hold', id: b0.id, on: true });
  h.runs[0].finish(0, '第 0 轮完成');
  await until(async () => !(await h.get(b0.id)).running);
});

test('A1 主控对话：queue-send（在跑时停掉当前轮释放账号并插队发送；没在跑时直接发）', async (t) => {
  const h = makeChatHarness(t);
  const [, b0] = await h.post({ action: 'send', cwd: h.proj, text: '正在跑的一轮' });
  await h.post({ action: 'send', id: b0.id, text: '排队1', messageKey: 'k1' });
  await h.post({ action: 'send', id: b0.id, text: '排队2', messageKey: 'k2' });
  await h.post({ action: 'send', id: b0.id, text: '排队3', messageKey: 'k3' });

  // 在跑时对下标 1（排队2）调 queue-send：停掉当前轮，账号释放，标记已停止/abandoned，排队2第一个发出，其余保持 [排队1, 排队3]
  const [cs, bs] = await h.post({ action: 'queue-send', id: b0.id, i: 1, expect: 'k2' });
  assert.equal(cs, 200, bs.error);
  await until(() => h.runs.length >= 2, '等待排队2发出');
  assert.match(h.runs[1].promptText, /^排队2\n\n【本轮状态】北京时间 [\d: -]+；本轮额度：test；另有 2 条消息待发送$/);
  // 账号已为第一轮释放（ok=false），ledger 记为 abandoned，消息含已停止
  assert.ok(h.accountEvents.some((e) => e.ev === 'finish' && e.ok === false));
  assert.equal(h.ledgerEvents[0].result, 'abandoned');
  const mid = await h.get(b0.id);
  assert.ok(mid.msgs.some((m) => m.role === 'sys' && /已停止/.test(m.text)));
  assert.deepEqual(mid.queue, ['排队1', '排队3']);

  // 打开手动模式，结束排队2，确认 排队1 / 排队3 留在队列不自动出队
  await h.post({ action: 'queue-hold', id: b0.id, on: true });
  h.runs[1].finish(0, '排队2完成');
  const idle = await until(async () => { const d = await h.get(b0.id); return !d.running && d; });
  assert.equal(idle.queueHold, true);
  assert.deepEqual(idle.queue, ['排队1', '排队3']);
  assert.equal(h.runs.length, 2);

  // 没在跑时对下标 1（排队3）调 queue-send：直接发 排队3，队列剩余 [排队1]
  const [cs2, bs2] = await h.post({ action: 'queue-send', id: b0.id, i: 1, expect: 'k3' });
  assert.equal(cs2, 200, bs2.error);
  await until(() => h.runs.length >= 3, '等待没在跑时发出排队3');
  assert.match(h.runs[2].promptText, /^排队3\n\n【本轮状态】北京时间 [\d: -]+；本轮额度：test；另有 1 条消息待发送$/);
  assert.deepEqual((await h.get(b0.id)).queue, ['排队1']);

  h.runs[2].finish(0, '排队3完成');
  await until(async () => !(await h.get(b0.id)).running);
  assert.deepEqual((await h.get(b0.id)).queue, ['排队1']);

  // 没在跑时 queue-send 发不出去（没空闲账号）：报错，草稿放回原位不丢
  h.ctl.noSlot = true;
  const [cs3] = await h.post({ action: 'queue-send', id: b0.id, i: 0, expect: 'k1' });
  assert.notEqual(cs3, 200);
  assert.deepEqual((await h.get(b0.id)).queue, ['排队1']);
  h.ctl.noSlot = false;

  // 模拟服务重启：重新实例化 flowChat，验证 queueHold 与未发草稿均保持
  const reloaded = h.build();
  const [, afterBoot] = await reloaded.handle('/flow/chat', 'GET', new URLSearchParams({ id: b0.id }), null, 'console');
  assert.equal(afterBoot.queueHold, true);
  assert.deepEqual(afterBoot.queue, ['排队1']);
});

// ============================================================================
// Code 会话（/flow/code/session）草稿箱测试
// ============================================================================
const FAKE_CLAUDE_CODE_SCRIPT = `'use strict';
const fs = require('node:fs');
const [controlDir] = process.argv.slice(2);
let promptText = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { promptText += chunk; });
process.stdin.on('end', () => {
  const txt = promptText.trim();
  if (txt === '/context' || !txt) {
    return process.exit(0);
  }
  const logFile = controlDir + '/prompts.jsonl';
  const existing = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\\n').filter(Boolean) : [];
  const idx = existing.length;
  fs.appendFileSync(logFile, JSON.stringify({ idx, text: txt }) + '\\n', 'utf8');
  const gateFile = controlDir + '/release-' + idx;
  process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'code-sid-q', model: 'claude-sonnet-4-6' }) + '\\n');
  const check = () => {
    if (fs.existsSync(gateFile)) {
      process.stdout.write(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '答复:' + txt }] } }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'result', session_id: 'code-sid-q', result: '答复:' + txt, is_error: false }) + '\\n');
      process.exit(0);
    }
    setTimeout(check, 20);
  };
  check();
});
process.stdin.resume();
`;

// 子进程管道与回环监听分开探测。只有管道被系统拒绝时才用内存流运行同一份假 CLI。
function pipeBlocked() {
  const res = require('node:child_process').spawnSync(process.execPath, ['-e', ''], { windowsHide: true });
  if (res.error && !['EPERM', 'EACCES'].includes(res.error.code)) throw res.error;
  return Boolean(res.error);
}
function inProcessCli(cmd, args) {
  const { PassThrough } = require('node:stream');
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, signalCode: null,
  });
  let timer;
  const exit = code => {
    if (child.exitCode !== null) return;
    child.exitCode = code;
    clearTimeout(timer);
    child.stdout.end(); child.stderr.end();
    setImmediate(() => { child.emit('exit', code); child.emit('close', code); });
  };
  child.kill = () => exit(143);
  require('node:vm').runInNewContext(FAKE_CLAUDE_CODE_SCRIPT, {
    require, process: { argv: [cmd, ...args], stdin: child.stdin, stdout: child.stdout, exit },
    setTimeout: (fn, ms) => { if (child.exitCode === null) timer = setTimeout(fn, ms); },
  });
  return child;
}

async function makeCodeHarness(t, waitForSlot) {
  await require('./fixtures/loopback.js').loopback(t);
  const piped = pipeBlocked();
  const dir = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), 'ax-q-code-')));
  tmpDirs.push(dir);
  const home = path.join(dir, 'home');
  const conf = path.join(dir, 'conf');
  const proj = path.join(dir, 'proj');
  const ctrl = path.join(dir, 'ctrl');
  for (const d of [home, conf, proj, ctrl]) fs.mkdirSync(d, { recursive: true });
  const script = path.join(dir, 'fake-claude.js');
  await fsp.writeFile(script, FAKE_CLAUDE_CODE_SCRIPT, 'utf8');

  const accountEvents = [];
  const build = () => createCodeSession({
    HOME: home, CONF_DIR: conf,
    ...(piped && { spawn: inProcessCli }),
    local: { env: { VPSC_LOCAL_CONTROL: '1', VPSC_CONF_DIR: conf }, dirs: () => [proj] },
    bins: { claude: { cmd: process.execPath, args: [script, ctrl] } },
    cliCaps: { claude: { available: true, permModes: ['ask', 'auto-edit', 'auto', 'plan'] } },
    accounts: {
      select: async (job) => {
        accountEvents.push({ ev: 'select', id: job.id });
        if (waitForSlot) await waitForSlot;
        return { slot: 'default' };
      },
      finish: async (job, ok) => { accountEvents.push({ ev: 'finish', id: job.id, ok }); },
    },
  });

  const code = build();
  t.after(() => code.close());
  const post = (b, source = 'console') => code.handle('/flow/code/session', 'POST', new URLSearchParams(), async () => b, source);
  const get = async (id) => (await code.handle('/flow/code/session', 'GET', new URLSearchParams({ id }), null, 'console'))[1];
  const release = (idx) => fs.writeFileSync(path.join(ctrl, 'release-' + idx), '1');
  const promptOf = (idx) => {
    const f = path.join(ctrl, 'prompts.jsonl');
    if (!fs.existsSync(f)) return null;
    const rows = fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
    return rows[idx]?.text ?? null;
  };
  return { dir, home, conf, proj, ctrl, accountEvents, code, build, post, get, release, promptOf };
}

test('A1 Code 会话：调序、越界 400、取出、来源 403、并发 409、queue-send（在跑/没在跑）、手动模式及重启保持', async (t) => {
  const h = await makeCodeHarness(t);

  // 开启第 0 轮并让其阻塞运行
  const [c0, s0] = await h.post({ action: 'send', executor: 'claude', cwd: h.proj, text: 'Code第0轮' });
  assert.equal(c0, 200, s0.error);
  assert.equal(s0.queueHold, false);
  await until(() => h.promptOf(0) !== null, '等待第0轮启动');

  // 排队 3 条，带附件、model、effort、permMode、messageKey
  const [, q1] = await h.post({ action: 'send', id: s0.id, text: '草稿1', messageKey: 'cm-1' });
  const [, q2] = await h.post({
    action: 'send', id: s0.id, text: '草稿2', model: 'opus', effort: 'xhigh', permMode: 'plan',
    attachments: [{ name: 'a.txt', path: 'src/a.txt', kind: 'file' }], messageKey: 'cm-2',
  });
  const [, q3] = await h.post({ action: 'send', id: s0.id, text: '草稿3', messageKey: 'cm-3' });
  assert.deepEqual(q3.queue.map((x) => x.text), ['草稿1', '草稿2', '草稿3']);

  // 非 console 来源 403
  for (const act of ['queue-move', 'queue-send', 'queue-take', 'queue-hold']) {
    const [sc] = await h.post({ action: act, id: s0.id, from: 0, to: 1, i: 0, on: true }, 'client');
    assert.equal(sc, 403);
    const [sn] = await h.post({ action: act, id: s0.id, from: 0, to: 1, i: 0, on: true }, 'node');
    assert.equal(sn, 403);
  }

  // 调序：把下标 2（草稿3）移到 0
  const [cm, bm] = await h.post({ action: 'queue-move', id: s0.id, from: 2, to: 0, expect: q3.queue[2].t });
  assert.equal(cm, 200, bm.error);
  assert.deepEqual(bm.queue.map((x) => x.text), ['草稿3', '草稿1', '草稿2']);

  // 越界 400
  assert.equal((await h.post({ action: 'queue-move', id: s0.id, from: -1, to: 0 }))[0], 400);
  assert.equal((await h.post({ action: 'queue-move', id: s0.id, from: 0, to: 8 }))[0], 400);

  // 并发 expect 409（下标 0 现在是 草稿3，用 草稿1 的 t / messageKey 必报 409）
  assert.equal((await h.post({ action: 'queue-move', id: s0.id, from: 0, to: 1, expect: q1.queue[0].t }))[0], 409);
  assert.equal((await h.post({ action: 'queue-take', id: s0.id, i: 0, expect: 'cm-1' }))[0], 409);
  assert.equal((await h.post({ action: 'queue-send', id: s0.id, i: 0, expect: 'cm-1' }))[0], 409);
  assert.equal((await h.post({ action: 'unqueue', id: s0.id, i: 0, expect: 'cm-1' }))[0], 409);
  assert.deepEqual((await h.get(s0.id)).queue.map((x) => x.text), ['草稿3', '草稿1', '草稿2']);

  // 取出下标 2（草稿2）
  const [ct, bt] = await h.post({ action: 'queue-take', id: s0.id, i: 2, expect: 'cm-2' });
  assert.equal(ct, 200, bt.error);
  assert.equal(bt.taken.text, '草稿2');
  assert.equal(bt.taken.model, 'opus');
  assert.equal(bt.taken.effort, 'xhigh');
  assert.equal(bt.taken.permMode, 'plan');
  assert.deepEqual(bt.taken.attachments, [{ name: 'a.txt', path: 'src/a.txt', kind: 'file' }]);
  assert.deepEqual(bt.queue.map((x) => x.text), ['草稿3', '草稿1']);

  // 再补一条草稿4，此时队列为 [草稿3, 草稿1, 草稿4]
  await h.post({ action: 'send', id: s0.id, text: '草稿4', messageKey: 'cm-4' });

  // 在跑时 queue-send 下标 1（草稿1）：停掉第 0 轮（标 stopped、释放账号），草稿1 第一个发出，其余保持 [草稿3, 草稿4]
  const [cs1, bs1] = await h.post({ action: 'queue-send', id: s0.id, i: 1, expect: 'cm-1' });
  assert.equal(cs1, 200, bs1.error);
  await until(() => h.promptOf(1) !== null, '等待草稿1插队发出');
  assert.equal(h.promptOf(1), '草稿1');
  assert.ok(h.accountEvents.some((e) => e.ev === 'finish' && e.ok === false), '被停掉的一轮账号应释放');
  const mid = await h.get(s0.id);
  assert.equal(mid.turns[0].status, 'stopped');
  assert.deepEqual(mid.queue.map((x) => x.text), ['草稿3', '草稿4']);

  // 打开手动模式，再放行第 1 轮（草稿1）：结束后不自动出队
  const [ch, bh] = await h.post({ action: 'queue-hold', id: s0.id, on: true });
  assert.equal(ch, 200, bh.error);
  assert.equal(bh.queueHold, true);
  h.release(1);
  const idle = await until(async () => { const d = await h.get(s0.id); return !d.running && d; }, '等待第1轮结束');
  assert.equal(idle.queueHold, true);
  assert.deepEqual(idle.queue.map((x) => x.text), ['草稿3', '草稿4']);
  assert.equal(h.promptOf(2), null, '手动模式下本轮结束绝不自动出队');

  // 没在跑时 queue-send 下标 1（草稿4）：直接发出草稿4，剩余 [草稿3]
  const [cs2, bs2] = await h.post({ action: 'queue-send', id: s0.id, i: 1, expect: 'cm-4' });
  assert.equal(cs2, 200, bs2.error);
  await until(() => h.promptOf(2) !== null, '等待草稿4直接发出');
  assert.equal(h.promptOf(2), '草稿4');
  h.release(2);
  const afterIdle = await until(async () => { const d = await h.get(s0.id); return !d.running && d; }, '等待草稿4完成');
  assert.deepEqual(afterIdle.queue.map((x) => x.text), ['草稿3']);

  // 模拟服务重启：新实例读取磁盘，queueHold 和未发草稿都保持
  h.code.close();
  const reloaded = h.build();
  t.after(() => reloaded.close());
  const [gr, dr] = await reloaded.handle('/flow/code/session', 'GET', new URLSearchParams({ id: s0.id }), null, 'console');
  assert.equal(gr, 200, dr.error);
  assert.equal(dr.queueHold, true);
  assert.deepEqual(dr.queue.map((x) => x.text), ['草稿3']);
});

test('A1 Code 会话：没在跑时 queue-send 发不出去，草稿放回原位不丢', async (t) => {
  const h = await makeCodeHarness(t);
  const [c0, b0] = await h.post({ action: 'send', executor: 'claude', cwd: h.proj, text: '正在跑的一轮' });
  assert.equal(c0, 200, b0.error);
  await h.post({ action: 'send', id: b0.id, text: '草稿A' });
  await h.post({ action: 'send', id: b0.id, text: '草稿B' });
  await h.post({ action: 'queue-hold', id: b0.id, on: true });
  h.release(0);
  await until(async () => !(await h.get(b0.id)).running, '等第一轮结束');
  assert.deepEqual((await h.get(b0.id)).queue.map((q) => q.text), ['草稿A', '草稿B']);

  // 工作目录没了：send 报 409，第 1 条（草稿B）要回到原位
  await fsp.rm(h.proj, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 });
  const [cs, bs] = await h.post({ action: 'queue-send', id: b0.id, i: 1 });
  assert.equal(cs, 409, bs.error);
  assert.deepEqual((await h.get(b0.id)).queue.map((q) => q.text), ['草稿A', '草稿B']);
});

test('停止只停正在回答的一轮，Code 和主控的长草稿、附件都能完整取回', async t => {
  for (const code of [false, true]) {
    const h = code ? await makeCodeHarness(t) : makeChatHarness(t);
    const [, { id }] = await h.post({ action: 'send', executor: 'claude', cwd: h.proj, text: '进行中' });
    if (code) await until(() => h.promptOf(0));
    const text = '下次再发'.repeat(100), attachments = [{ path: '文章.txt' }];
    await h.post({ action: 'send', id, text, attachments });
    const [sc, stopped] = await h.post({ action: 'stop', id });
    assert.equal(sc, 200); assert.equal(stopped.queueHold, true);
    await until(async () => !(await h.get(id)).running);
    const d = await h.get(id);
    assert.equal(d.queueHold, true); assert.equal(d.queue.length, 1);
    assert.equal(code ? h.promptOf(1) : h.runs[1] || null, null);
    const [, { taken }] = await h.post({ action: 'queue-take', id, i: 0 });
    assert.equal(taken.text, text); assert.deepEqual(taken.attachments, attachments);
  }
});

test('Code 等待账号期间点停止，停稳前刚排入的草稿也标成暂停', async t => {
  let finish;
  const h = await makeCodeHarness(t, new Promise(resolve => { finish = resolve; }));
  const [, { id }] = await h.post({ action: 'create', executor: 'claude', cwd: h.proj });
  const pending = h.post({ action: 'send', id, text: '先看看目录' });
  await until(() => h.accountEvents.some(x => x.ev === 'select'));
  await h.post({ action: 'stop', id });
  const [, queued] = await h.post({ action: 'send', id, text: '还没发出的内容' });
  finish(); await pending;
  assert.equal(queued.queued, true); assert.equal(queued.queueHold, true);
  const d = await h.get(id);
  assert.equal(d.running, false); assert.equal(d.queueHold, true);
  assert.deepEqual(d.queue.map(q => q.text), ['还没发出的内容']);
  assert.equal(h.promptOf(0), null);
});

test('主控已点停止、进程尚未退出时，排队回执立即说明暂停', async t => {
  const h = makeChatHarness(t);
  const [, { id }] = await h.post({ action: 'send', cwd: h.proj, text: '先看看' });
  await h.post({ action: 'stop', id });
  const [, queued] = await h.post({ action: 'send', id, text: '晚一点发' });
  const d = await until(async () => { const r = await h.get(id); return !r.running && r; });
  assert.equal(queued.queueHold, true);
  assert.deepEqual(d.queue, ['晚一点发']); assert.equal(h.runs.length, 1);
});

test('主控重启以及账号用不了时，保留待发原文并暂停后续消息', async t => {
  const h = makeChatHarness(t);
  const [, { id }] = await h.post({ action: 'send', cwd: h.proj, text: '进行中' });
  for (const text of ['第二句', '第三句']) await h.post({ action: 'send', id, text });
  const start = h.build();
  const [, d] = await start.handle('/flow/chat', 'GET', new URLSearchParams({ id }), null, 'console');
  assert.equal(d.queueHold, true); assert.deepEqual(d.queue, ['第二句', '第三句']);
  h.ctl.noSlot = true; h.runs[0].finish(0);
  const restored = await until(async () => { const r = await h.get(id); return r.msgs.some(m => /没发出去/.test(m.text)) && r; });
  assert.deepEqual(restored.queue, d.queue); assert.equal(restored.queueHold, true);
});

test('Code 自动取下一条时文件夹已移走，原文留在本对话', async t => {
  const h = await makeCodeHarness(t);
  const [, { id }] = await h.post({ action: 'send', executor: 'claude', cwd: h.proj, text: '进行中' });
  await until(() => h.promptOf(0));
  await h.post({ action: 'send', id, text: '明天再看' });
  // 用模拟的目录消失避免 Windows 锁住正在使用的临时目录。
  const exists = fs.existsSync;
  t.mock.method(fs, 'existsSync', f => f !== h.proj && exists(f));
  const stat = fs.statSync;
  t.mock.method(fs, 'statSync', (f, ...args) => {
    if (f === h.proj) throw Object.assign(Error('目录已移走'), { code: 'ENOENT' });
    return stat(f, ...args);
  });
  h.release(0);
  const d = await until(async () => { const r = await h.get(id); return !r.running && r.queueHold && r; });
  assert.deepEqual(d.queue.map(q => q.text), ['明天再看']);
});
