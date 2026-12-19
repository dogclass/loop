'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const fsp = fs.promises;
const os = require('node:os');
const path = require('node:path');

const makeAi = require('../ai.js');
const flowChat = require('../flow-chat.js');
const dedupe = require('../account-dedupe.js');

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test('L2-10：codexRpc 过滤父进程网关环境变量，同时保留 PATH、HOME 与 CODEX_HOME 并正常完成 RPC', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-l210-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const conf = path.join(home, '.config', 'vpsc');
  const codexHome = path.join(home, '.codex-work');
  for (const d of [home, conf, codexHome]) fs.mkdirSync(d, { recursive: true });

  const envKeys = ['OPENAI_API_KEY', 'CODEX_API_KEY', 'OPENAI_BASE_URL', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_OAUTH_TOKEN'];
  const saved = Object.fromEntries(envKeys.map(k => [k, process.env[k]]));
  t.after(() => {
    for (const k of envKeys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });
  process.env.OPENAI_API_KEY = 'sk-leak-openai';
  process.env.CODEX_API_KEY = 'sk-leak-codex';
  process.env.OPENAI_BASE_URL = 'https://gateway.example.test/v1';
  process.env.ANTHROPIC_API_KEY = 'sk-leak-ant';
  process.env.ANTHROPIC_AUTH_TOKEN = 'tok-leak-ant';
  process.env.ANTHROPIC_BASE_URL = 'https://ant.example.test';
  process.env.CLAUDE_CODE_OAUTH_TOKEN = 'oauth-leak';

  let spawnedEnv = null;
  const ai = makeAi({
    HOME: home, CONF_DIR: conf, NAME_RE: /^[A-Za-z0-9_-]{1,32}$/,
    listSlotNames: () => ['default'],
    slotPaths: () => ({ dir: path.join(home, '.claude') }),
    loop: true,
    platform: {
      ...require('../platform/index.js'),
      accountExecutable: () => process.execPath,
      accountCommand: (bin, args) => [bin, args],
    },
    spawn(_exe, _args, opts) {
      spawnedEnv = opts.env;
      const p = Object.assign(new EventEmitter(), {
        pid: 0,
        stdin: Object.assign(new EventEmitter(), {
          write(line) {
            const msg = JSON.parse(line);
            if (msg.id === 2) setImmediate(() => p.stdout.emit('data', JSON.stringify({ id: 2, result: { rateLimits: { primary: { usedPercent: 10 } } } }) + '\n'));
            if (msg.id === 3) setImmediate(() => p.stdout.emit('data', JSON.stringify({ id: 3, result: { account: { email: 'a@b.test' } } }) + '\n'));
          },
        }),
        stdout: new EventEmitter(),
        kill() {},
      });
      return p;
    },
  });

  const res = await ai._t.codexRpc(codexHome);
  assert.ok(spawnedEnv, '应调用 spawn');
  // 正例：网关和 API key 环境变量均已移除
  for (const k of envKeys) assert.equal(spawnedEnv[k], undefined, k + ' 不应传给 Codex');
  // 反例：PATH、HOME、CODEX_HOME 均存在，RPC 正常返回结果
  assert.equal(spawnedEnv.CODEX_HOME, codexHome);
  assert.ok(spawnedEnv.PATH || spawnedEnv.Path);
  if (process.env.HOME) assert.equal(spawnedEnv.HOME, process.env.HOME);
  assert.equal(res[2].rateLimits.primary.usedPercent, 10);
  assert.equal(res[3].account.email, 'a@b.test');
});

test('L2-11：agy 主控对话占用的账号会被 busyChat 识别；reap 期间切为 current 后 remove 放弃且保留目录', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-l211-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const conf = path.join(home, '.config', 'vpsc');
  fs.mkdirSync(path.join(home, '.agy-homes', 'work'), { recursive: true });
  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  fs.mkdirSync(path.join(home, '.codex-dup'), { recursive: true });
  fs.mkdirSync(path.join(home, '.codex-idle'), { recursive: true });
  fs.mkdirSync(path.join(conf, 'flow'), { recursive: true });

  // 1. 正例：agy 主控对话占用 slot 'work' 时，flowChat.accountInUse('work', 'agy') 返回占用信息，ai.removeAccount 拒绝
  const agyId = require('../flow-chat-agy.js').ID;
  fs.writeFileSync(path.join(conf, 'flow', 'chats.json'), JSON.stringify([
    { id: 'chat-agy-1', master: agyId, slot: 'work', running: false, msgs: [], upd: Date.now() },
  ]));
  const chat = flowChat({ HOME: home, CONF_DIR: conf, NAME_RE: /^[A-Za-z0-9_-]{1,32}$/, getCfg: () => ({}) });
  chat.diagChats()[0].running = true;
  assert.ok(chat.accountInUse('work', agyId), 'agy 对话占用账号时应返回占用信息');
  assert.equal(chat.accountInUse('work', 'claude'), '', 'agy 对话不应误标 claude 账号占用');

  const ai = makeAi({
    HOME: home, CONF_DIR: conf, NAME_RE: /^[A-Za-z0-9_-]{1,32}$/,
    listSlotNames: () => ['default'],
    slotPaths: () => ({ dir: path.join(home, '.claude') }),
    busyChat: chat.accountInUse,
    flow: { accountInUse: () => '', clearAccount() {} },
  });
  await assert.rejects(() => ai.removeAccount({ id: agyId + ':work' }), /正在使用此账号/);
  assert.ok(fs.existsSync(path.join(home, '.agy-homes', 'work')));

  // 2. 正例：用可控 Promise 卡住 reap，期间把 dup 设为 current，放行后 remove 放弃、目录仍在
  const mkAuth = (sub) => JSON.stringify({
    tokens: { access_token: 'fixture-codex-token', id_token: 'h.' + Buffer.from(JSON.stringify({ sub, email: sub + '@example.test' })).toString('base64url') + '.s' },
  });
  fs.writeFileSync(path.join(home, '.codex', 'auth.json'), mkAuth('same-user'));
  fs.writeFileSync(path.join(home, '.codex-dup', 'auth.json'), mkAuth('same-user'));
  fs.writeFileSync(path.join(home, '.codex-idle', 'auth.json'), mkAuth('same-user'));

  let curSlot = 'default';
  let procAlive = { dup: 9999, idle: 0 };
  const reapEntered = deferred();
  const reapRelease = deferred();
  const svc = dedupe.service({
    HOME: home, CONF_DIR: conf, NAME_RE: /^[A-Za-z0-9_-]{1,32}$/,
    reapBeforeRemove: true,
    homeOf: (_tool, slot) => (slot === 'default' ? path.join(home, '.codex') : path.join(home, '.codex-' + slot)),
    slotPaths: () => ({ dir: path.join(home, '.claude') }),
    current: () => curSlot,
    names: () => ['default', 'dup', 'idle'],
    busy: () => '',
    procs: (dir) => (dir.endsWith('.codex-dup') ? procAlive.dup : 0),
    reapDir: async () => {
      reapEntered.resolve();
      await reapRelease.promise;
      procAlive.dup = 0;
      return { stopped: 1 };
    },
    clear() {},
    log() {},
    beat() {},
  });

  const removeP = svc.remove({ id: 'codex:dup', duplicateOf: 'default' });
  await reapEntered.promise;
  // reap 期间切换为当前账号
  curSlot = 'dup';
  reapRelease.resolve();
  await assert.rejects(removeP, /不能移除 default 或当前账号/);
  assert.ok(fs.existsSync(path.join(home, '.codex-dup')), '被放弃移除的账号目录必须保留');

  // 3. 反例：空闲的重复账号照常被去重删除
  curSlot = 'default';
  const okRes = await svc.remove({ id: 'codex:idle', duplicateOf: 'default' });
  assert.equal(okRes.ok, true);
  assert.equal(fs.existsSync(path.join(home, '.codex-idle')), false);
});

test('L2-12：readNew 按文件路径串行避免重复读取增量，不同文件可并行且单次结果不变', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-l212-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const conf = path.join(home, '.config', 'vpsc');
  for (const d of [home, conf]) fs.mkdirSync(d, { recursive: true });

  const fileA = path.join(root, 'a.jsonl');
  const fileB = path.join(root, 'b.jsonl');
  const linesA = [{ n: 1 }, { n: 2 }, { n: 3 }].map(x => JSON.stringify(x)).join('\n') + '\n';
  const linesB = [{ n: 10 }, { n: 20 }].map(x => JSON.stringify(x)).join('\n') + '\n';
  fs.writeFileSync(fileA, linesA);
  fs.writeFileSync(fileB, linesB);

  const ai = makeAi({
    HOME: home, CONF_DIR: conf, NAME_RE: /^[A-Za-z0-9_-]{1,32}$/,
    listSlotNames: () => ['default'],
    slotPaths: () => ({ dir: path.join(home, '.claude') }),
  });

  // 正例：同一文件并发调用 readNew 两次，增量只读一次不重复
  const seenSame = [];
  const [f1, f2] = await Promise.all([
    ai._t.readNew(fileA, o => seenSame.push(o.n)),
    ai._t.readNew(fileA, o => seenSame.push(o.n)),
  ]);
  assert.deepEqual(seenSame, [1, 2, 3], '并发两次 readNew 不得重复消费同一段增量');
  assert.equal(f1.off, Buffer.byteLength(linesA));
  assert.equal(f2.off, Buffer.byteLength(linesA));

  // 再追加新行并并发两次，只读新增部分
  fs.appendFileSync(fileA, JSON.stringify({ n: 4 }) + '\n');
  const seenInc = [];
  await Promise.all([
    ai._t.readNew(fileA, o => seenInc.push(o.n)),
    ai._t.readNew(fileA, o => seenInc.push(o.n)),
  ]);
  assert.deepEqual(seenInc, [4]);

  // 反例：不同文件可以并行执行（fileA 暂停时 fileB 仍能立即打开并完成）
  const fileC = path.join(root, 'c.jsonl');
  fs.writeFileSync(fileC, JSON.stringify({ n: 99 }) + '\n');
  const origOpen = fsp.open;
  const openGate = deferred();
  const cEntered = deferred();
  let bFinishedWhileCHeld = false;
  t.mock.method(fsp, 'open', async (p, ...rest) => {
    if (p === fileC) {
      cEntered.resolve();
      await openGate.promise;
    }
    return origOpen.call(fsp, p, ...rest);
  });
  const seenC = [];
  const seenB = [];
  const pC = ai._t.readNew(fileC, o => seenC.push(o.n));
  await cEntered.promise;
  await ai._t.readNew(fileB, o => seenB.push(o.n));
  bFinishedWhileCHeld = true;
  openGate.resolve();
  await pC;
  assert.equal(bFinishedWhileCHeld, true, '不同文件不应互相阻塞');
  assert.deepEqual(seenB, [10, 20]);
  assert.deepEqual(seenC, [99]);

  // 异常情况：读取不存在文件时正常 reject 且不产生未处理拒绝、也不阻塞同路径后续读取
  const missingFile = path.join(root, 'later.jsonl');
  await assert.rejects(() => ai._t.readNew(missingFile, () => {}), /ENOENT/);
  fs.writeFileSync(missingFile, JSON.stringify({ n: 7 }) + '\n');
  const seenLater = [];
  await ai._t.readNew(missingFile, o => seenLater.push(o.n));
  assert.deepEqual(seenLater, [7]);
});
