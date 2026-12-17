'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { fixture, write } = require('./helpers/home-node.js');
const { runJob, sweepKept } = require('../../local/node-work.js');
const proto = require('../node-proto.js');

function clock() {
  let time = 100000, id = 0;
  const timers = new Map();
  return { now: () => time, set(fn, ms) { timers.set(++id, { at: time + ms, fn }); return id; },
    clear(i) { timers.delete(i); }, advance(ms) {
      const end = time + ms;
      for (;;) {
        const next = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
        if (!next || next[1].at > end) break;
        time = next[1].at; timers.delete(next[0]); next[1].fn();
      }
      time = end;
    } };
}
function job(t, extra = {}) {
  const a = fixture(t);
  // 本人登录与隔离登录都按进程环境找材料，统一指到每个用例自己的临时目录。
  for (const [name, subdir] of [['CODEX_HOME', '.codex'], ['XDG_DATA_HOME', '.local/share']]) {
    const before = process.env[name];
    process.env[name] = path.join(a.temp, subdir);
    t.after(() => { if (before === undefined) delete process.env[name]; else process.env[name] = before; });
  }
  const spec = { ...a.spec, verify: '', retries: 0, budget: { mins: 20, tok: 100, amount: 2, hardMs: 1200000, warnMs: 600000 },
    timeouts: { ...a.spec.timeouts, idleMs: 900000 }, switching: { account: true, model: true, sensitive: false, level: 'mid' }, ...extra };
  return { ...a, spec, clock: clock(), owner: a.temp };
}
test('预算签名绑定硬软线、看门狗与换号授权，旧 spec 可省略', t => {
  const a = job(t), hash = proto.specHash(a.spec);
  for (const changed of [{ budget: { ...a.spec.budget, hardMs: 1300000 } }, { timeouts: { ...a.spec.timeouts, idleMs: 1 } },
    { switching: { ...a.spec.switching, account: false } }]) assert.notEqual(proto.specHash({ ...a.spec, ...changed }), hash);
  assert.throws(() => proto.checkSpec({ ...a.spec, budget: { ...a.spec.budget, warnMs: -1 } }));
});
test('节点断线仍在硬线终止，保留补丁；新 attempt 从磁盘接续 token、时长', async t => {
  const a = job(t), events = [];
  const run = (attempt, execute) => runJob({ ...a, spec: { ...a.spec, attempt }, execute, emit: e => events.push(e) });
  const first = await run(1, async ({ cwd, state, emit }) => {
    a.clock.advance(600000); write(cwd, 'partial', 'first');
    state.tok = { in: 60, out: 0 }; emit({ kind: 'tok', tok: state.tok });
  });
  assert.equal(first.status, 'ok', first.error);
  a.clock.advance(86400000);
  const second = await run(2, async ({ cwd, state, emit, signal }) => {
    write(cwd, 'partial', 'second'); a.clock.advance(100);
    state.tok ||= { in: 0, out: 0 }; state.tok.out += 40; emit({ kind: 'tok', tok: state.tok });
    assert.ok(signal.aborted);
  });
  assert.equal(second.status, 'failed'); assert.match(second.error, /到预算/);
  assert.equal(second.runUsage.ms, 600100); assert.equal(second.runUsage.tokens, 100);
  assert.ok(second.files.some(f => f.path === 'partial'));
  assert.equal(events.filter(e => e.kind === 'budget').length, 1);
});
test('看门狗按任何字节重置，15 分钟无输出及自定义阈值终止；预算时间独立', async t => {
  const a = job(t);
  for (const [id, idleMs, hardMs, reason] of [['default', 900000, 3600000, '卡住超时'], ['short', 37, 6000, '卡住超时'], ['budget', 10000, 1200, '到预算']]) {
    const r = await runJob({ ...a, spec: { ...a.spec, id, budget: { hardMs, warnMs: Math.floor(hardMs / 2) }, timeouts: { ...a.spec.timeouts, idleMs } },
      execute: async ({ activity, signal }) => {
        const since = Math.min(idleMs - (idleMs === 900000 ? 60000 : 1), hardMs - 1);
        a.clock.advance(since); assert.equal(signal.aborted, false); activity();
        a.clock.advance(Math.min(idleMs, hardMs - since) - 1); assert.equal(signal.aborted, false);
        a.clock.advance(1); assert.ok(signal.aborted);
      } });
    assert.match(r.error, new RegExp(reason)); assert.equal(r.status, 'failed');
  }
});
test('验收与起点验收不占时长，多轮执行累计', async t => {
  const a = job(t); let rounds = 0;
  const r = await runJob({ ...a, spec: { ...a.spec, verify: 'node check.js', retries: 1 },
    execute: async () => { rounds++; a.clock.advance(300); },
    verifyRun: async () => { a.clock.advance(800000); return { code: rounds === 1 ? 1 : 0, stdout: Buffer.from(''), stderr: Buffer.from('') }; } });
  assert.equal(rounds, 2); assert.equal(r.runUsage.ms, 600); assert.equal(r.verifyBaseMs, 800000);
});
test('OpenCode 余额、免费限额、模型不可用及开跑冷却只在本节点模型中选择', async t => {
  const a = job(t), models = ['p/one', 'p/two', 'p/one-free', 'p/two-free'];
  async function attempt(id, model, failures) {
    const calls = [];
    const r = await runJob({ ...a, spec: { ...a.spec, id, executor: 'opencode', model }, models,
      execute: async ({ spec, state, cwd }) => {
        calls.push([spec.model, state.sid, cwd]); state.sid = 'session';
        if (failures.length) throw Error(failures.shift());
      } });
    assert.equal(r.status, 'ok', r.error); assert.equal(new Set(calls.map(row => row[2])).size, 1);
    return calls.map(row => row.slice(0, 2));
  }
  assert.deepEqual(await attempt('missing','p/one',['model not found']), [['p/one',undefined],['p/two','session']]);
  assert.deepEqual(await attempt('pay','p/one',['insufficient balance','429']), [['p/one',undefined],['p/one-free','session'],['p/two-free','session']]);
  assert.deepEqual(await attempt('cool','p/one',[]), [['p/two-free',undefined]]);
});
test('Codex 换本机已登录号在原副本续做，四次上限和无备用原因，原文不进回执', async t => {
  const a = job(t); const calls = [];
  for (const slot of ['default','b','c','d','e','f'])
    write(a.owner, (slot === 'default' ? '.codex' : '.codex-' + slot) + '/auth.json', JSON.stringify({ tokens: { access_token: 'fixture-private-' + slot } }));
  const r = await runJob({ ...a, spec: { ...a.spec, accountSlot: 'default' }, execute: async ({ spec, state, cwd }) => {
    calls.push([spec.accountSlot, cwd, state.sid]); state.sid = 'previous';
    throw Error('usage_limit_exceeded upstream-marker');
  } });
  assert.deepEqual(calls.map(c => c[0]), ['default','b','c','d','e']); assert.equal(new Set(calls.map(c => c[1])).size, 1);
  assert.ok(calls.every(c => !c[2])); assert.equal(r.failure.kind, 'codex_quota');
  assert.match(r.error, /4 次/); assert.ok(!JSON.stringify(r).includes('upstream-marker'));
  const no = await runJob({ ...a, spec: { ...a.spec, executor: 'opencode', model: 'p/test' }, execute: async () => { throw Error('insufficient balance upstream-marker'); } });
  assert.match(no.error, /没有.*模型/); assert.ok(!JSON.stringify(no).includes('upstream-marker'));
});

test('长得像邮箱的：回复打码、二进制照常交，原文不进回执和日志；上游失败只给固定原因', async t => {
  const a = job(t), marker = 'runner' + '@' + 'example.invalid';
  for (const source of ['binary','answer','upstream']) {
    const seen = [];
    const r = await runJob({ ...a, spec: { ...a.spec, id: source }, emit: e => seen.push(e),
      execute: async ({ cwd, state, emit }) => {
        if (source === 'binary') fs.writeFileSync(path.join(cwd, 'private.bin'), Buffer.concat([Buffer.of(0), Buffer.from(marker)]));
        if (source === 'answer') { state.answer = marker; emit({ kind: 'answer', text: marker }); }
        if (source === 'upstream') throw Error('卡住超时 ' + marker);
      } });
    if (source === 'upstream') { assert.equal(r.status, 'failed'); assert.equal(r.patch, undefined); }
    else assert.equal(r.status, 'ok', r.error);
    if (source === 'binary') assert.ok(r.patch);
    if (source === 'answer') assert.match(r.answer, /\[已打码\]/);
    assert.ok(!JSON.stringify([r, seen]).includes(marker));
  }
});
test('二进制和回复里出现当单凭据原文仍整单拒收', async t => {
  const a = job(t), marker = 'opaque-fixture-' + 'credential-31';
  for (const source of ['binary','answer']) {
    const r = await runJob({ ...a, spec: { ...a.spec, id: 'exact-' + source }, privateText: s => s.includes(marker),
      execute: async ({ cwd, state }) => {
        if (source === 'binary') fs.writeFileSync(path.join(cwd, 'private.bin'), Buffer.concat([Buffer.of(0), Buffer.from(marker)]));
        if (source === 'answer') state.answer = marker;
      } });
    assert.equal(r.status, 'failed'); assert.equal(r.patch, undefined);
    assert.ok(!JSON.stringify(r).includes(marker));
  }
});
test('网关配置中的环境变量引用可进入补丁；同一份配置里写死的长得像凭据的值照常交、由 VPS 标出待核对', async t => {
  const { styleWhere } = require('../flow-private-output.js');
  const a = job(t);
  const ref = '{env:VPSC_GATEWAY_AUTH}';
  for (const [id, options] of [['reference', { apiKey: ref }], ['mixed', { apiKey: ref, password: 'fixture-private-value' }],
    ['suffix', { apiKey: ref + 'fixture-private-value' }]]) {
    const r = await runJob({ ...a, spec: { ...a.spec, id }, execute: async ({ cwd }) => {
      write(cwd, 'diagnostics', JSON.stringify({ provider: { vpsc: { options } } }));
    } });
    assert.equal(r.status, 'ok', r.error);
    const patch = Buffer.from(r.patch, 'base64');
    assert.ok(patch.includes(ref));
    assert.deepEqual(styleWhere(patch.toString()), id === 'reference' ? [] : ['diagnostics 第 1 行']);
  }
});
test('损坏检查点不能重置预算后继续开跑', async t => {
  const { usageFile } = require('../node-protection.js');
  const a = job(t);
  fs.writeFileSync(usageFile(a.dir, a.spec.id), '{}');
  const r = await runJob({ ...a, execute: async () => assert.fail('损坏检查点仍开跑') });
  assert.equal(r.status, 'failed'); assert.match(r.error, /保护记录/);
});
test('共用恢复循环保留 VPS 未抛出的部分输出和取消优先级', async () => {
  const { recovery } = require('../flow-recovery.js');
  let calls = 0;
  const flow = recovery({ noteUnclassified: () => calls++ });
  const state = { executor: 'agy', out: { err: 'unexpected' } };
  await flow.runSafe(state, async () => {}); assert.equal(calls, 1);
  state.budgetStop = '到预算'; await assert.rejects(flow.runSafe(state, async () => {}), /到预算/);
  delete state.budgetStop; state.cancelled = true; await assert.rejects(flow.runSafe(state, async () => {}), /已取消/);
});

test('本人和低权限 Windows 执行者由作业句柄收尾；Linux 结束整个执行者进程组，stderr 半行也喂看门狗', async t => {
  const { EventEmitter } = require('node:events');
  const { PassThrough } = require('node:stream');
  const vm = require('node:vm'), mod = require('node:module');
  const file = require.resolve('../../local/node-executor.js'), real = mod.createRequire(file);
  for (const mode of ['owner','account','linux']) {
    let processKills = 0, groupKills = 0, bytes = 0, started;
    const child = new EventEmitter();
    Object.assign(child, { pid: 17, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      kill() { processKills++; child.emit('close', 1); return true; } });
    const platform = { windows: mode !== 'linux', processGroup: mode === 'linux',
      killTree() { groupKills++; child.emit('close', 1); } };
    const box = { helper: () => 'helper', compile: async () => {}, boxed: () => ['helper',['--cwd','work','--','bin']], boxEnv: e => e };
    const module = { exports: {} };
    const mocks = { '../remote/platform/index.js': platform, './win-box/account.js': box,
      child_process: { spawn(file, args, opts) { started({ file, args, opts }); return child; } } };
    vm.compileFunction(fs.readFileSync(file, 'utf8'), ['require','module'])(id => mocks[id] || real(id), module);
    const ready = new Promise(resolve => { started = resolve; }), ctrl = new AbortController();
    const r = module.exports.run('bin', [], { cwd: 'work', ownerJob: 'state', env: {}, box: mode === 'account' ? { dir: 'state' } : null,
      activity: () => bytes++, signal: ctrl.signal });
    const launch = await ready;
    child.stdout.write(Buffer.from('a')); child.stderr.write(Buffer.from('b'));
    ctrl.abort(); await assert.rejects(r, /取消/);
    assert.equal(bytes, 2);
    assert.equal(mode === 'linux' ? groupKills : processKills, 1);
    if (mode === 'owner') { assert.equal(launch.file, 'helper'); assert.ok(launch.args.includes('--owner-job')); }
  }
  if (process.platform === 'win32') {
    const a = fixture(t), { run } = require('../../local/node-executor.js');
    const state = process.env.VPSC_PARITY_BOX_DIR;
    const child = "require('child_process').spawn(process.execPath,['-e', " +
      JSON.stringify("console.log(process.pid); setInterval(() => {}, 60000)") + "],{stdio:'inherit'});setInterval(() => {}, 60000)";
    for (const box of state ? [undefined, { dir: state, vars: {} }] : [undefined]) {
      const stop = new AbortController(); let descendant;
      await assert.rejects(run(process.execPath, ['-e', child], { cwd: process.env.SystemRoot, box, ownerJob: a.dir,
        signal: stop.signal, timeout: 30000, line(s) {
          if (/^\d+$/.test(s)) { descendant = Number(s); stop.abort(); }
        } }), /取消/);
      assert.ok(descendant);
      assert.throws(() => process.kill(descendant, 0), { code: 'ESRCH' });
    }
  }
});
test('隔离执行者换 Codex 号时更新临时家目录，旧号材料不进入下一轮补丁', async t => {
  const a = job(t), account = require('../../local/win-box/account.js');
  t.mock.method(account, 'grant', async () => {});
  t.mock.method(account, 'clearVault', async () => {});
  t.mock.method(account, 'asRunner', async (_dir, _cmd, args) => ({ code: 0, stdout: fs.readFileSync(args.at(-1)) }));
  for (const slot of ['default','b']) write(a.owner, (slot === 'b' ? '.codex-b' : '.codex') + '/auth.json',
    JSON.stringify({ tokens: { access_token: 'fake-local-' + slot } }));
  for (const kind of process.platform === 'linux' ? ['bwrap','account'] : ['account']) {
    a.clock.advance(86400000);
    const homes = [];
    const r = await runJob({ ...a, spec: { ...a.spec, id: kind, accountSlot: 'default' }, bwrapMode: kind === 'bwrap', accountMode: kind === 'account',
      execute: async ({ box, cwd }) => {
        homes.push(box.vars.CODEX_HOME);
        if (homes.length === 1) { write(cwd, 'half', 'progress'); throw Error('usage_limit_exceeded'); }
        assert.equal(fs.existsSync(homes[0]), false, '旧账号的可读临时登录目录应已收回');
        assert.equal(fs.readFileSync(path.join(cwd, 'half'), 'utf8'), 'progress');
        assert.match(fs.readFileSync(path.join(box.vars.CODEX_HOME, 'auth.json'), 'utf8'), /fake-local-b/);
        write(cwd, 'unsafe', 'fake-local-default');
      } });
    assert.equal(homes.length, 2); assert.notEqual(homes[0], homes[1]);
    assert.equal(r.status, 'failed'); assert.equal(r.patch, undefined);
  }
});

test('隔离 OpenCode 换 provider 保留原家目录和会话，仅交接下一家的凭据', async t => {
  const a = job(t), account = require('../../local/win-box/account.js');
  t.mock.method(account, 'grant', async () => {}); t.mock.method(account, 'clearVault', async () => {});
  t.mock.method(account, 'asRunner', async (_d, _bin, args) => ({ code: 0, stdout: fs.readFileSync(args.at(-1)) }));
  const entries = { one: { type: 'api', key: 'fake-one-private' }, two: { type: 'api', key: 'fake-two-private' } };
  write(a.owner, '.local/share/opencode/auth.json', JSON.stringify(entries));
  const homes = [];
  const r = await runJob({ ...a, spec: { ...a.spec, executor: 'opencode', model: 'one/m' }, models: ['one/m','two/m-free'],
    accountMode: true, execute: async ({ box, spec, state }) => {
      homes.push(box.vars.HOME);
      const auth = JSON.parse(fs.readFileSync(path.join(box.vars.HOME, '.local/share/opencode/auth.json')));
      assert.deepEqual(Object.keys(auth), [spec.model.split('/')[0]]);
      if (homes.length === 1) { state.sid = 'session'; throw Error('insufficient balance'); }
      assert.equal(state.sid, 'session');
    } });
  assert.equal(r.status, 'ok', r.error); assert.equal(homes.length, 2); assert.equal(homes[0], homes[1]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(a.owner, '.local/share/opencode/auth.json'))), entries);
});

test('副本准备耗时计入预算；跨 attempt 回报保留输入、输出各自的累计值', async t => {
  const a = job(t);
  for (const attempt of [1, 2]) {
    const r = await runJob({ ...a, spec: { ...a.spec, attempt }, emit: e => { if (e.status === 'preparing') a.clock.advance(123); },
      execute: async ({ state, emit }) => {
        state.tok ||= { in: 0, out: 0, cached: 0 }; state.tok.in += 5; state.tok.out += 2;
        emit({ kind: 'tok', tok: state.tok }); a.clock.advance(10);
      } });
    assert.equal(r.runUsage.ms, attempt * 133); assert.equal(r.tok.in, attempt * 5); assert.equal(r.tok.out, attempt * 2);
  }
});

test('自动重试选择本机先恢复的号，敏感单和同档为空均不跨档降级', async t => {
  const a = job(t);
  for (const slot of ['default','b']) write(a.owner, (slot === 'b' ? '.codex-b' : '.codex') + '/auth.json',
    JSON.stringify({ tokens: { access_token: 'fake-fixture-' + slot } }));
  const opts = { ...a, spec: { ...a.spec, accountSlot: 'default' } };
  const fail = await runJob({ ...opts, execute: async ({ spec }) => {
    throw Error('usage_limit_exceeded. try again at ' + new Date(a.clock.now() + (spec.accountSlot === 'b' ? 60000 : 600000)).toUTCString());
  } });
  a.clock.advance(fail.failure.until - a.clock.now() + 60000);
  let used;
  await runJob({ ...opts, spec: { ...opts.spec, id: 'retry' }, execute: async ({ spec }) => { used = spec.accountSlot; } });
  assert.equal(used, 'b');
  for (const [id, err, models, sensitive] of [['tier','model not found',['p/large'],false],['private','402',['p/model-free'],true]]) {
    let count = 0;
    const r = await runJob({ ...a, models, spec: { ...a.spec, id, executor: 'opencode', model: 'p/one',
      switching: { ...a.spec.switching, sensitive } }, execute: async () => { ++count; throw Error(err); } });
    assert.equal(count, 1); assert.equal(r.status, 'failed');
  }
});

test('尚未交回事件和结果就重启，也能从最近的执行检查点续算', t => {
  const { meter } = require('../node-protection.js');
  const a = job(t), state = {}, events = [];
  meter(a.dir, a.spec, a.clock, () => {}, state);
  state.tok = { in: 13, out: 2, cached: 1 }; a.clock.advance(12000);
  // 模拟整个旧进程消失：丢弃时钟及所有对象，不调用旧 meter 的收尾。
  const nextClock = clock(), restarted = {};
  const m = meter(a.dir, { ...a.spec, attempt: 2 }, nextClock, e => events.push(e), restarted);
  assert.deepEqual(restarted.tok, { in: 13, out: 2, cached: 1 });
  assert.equal(m.usage.ms, 12000); assert.equal(m.usage.tokens, 15);
  nextClock.advance(1200000 - 12000); assert.ok(m.signal.aborted);
  assert.equal(events.length, 1); m.close();
});

test('报文含当单私密值仍能分诊；拦截补丁也保留安全的预算和账号回执', async t => {
  const a = job(t), secret = 'opaque-fixture-value';
  for (const binary of [false, true]) {
    const r = await runJob({ ...a, spec: { ...a.spec, id: 'auth-' + binary }, privateText: s => s.includes(secret),
      execute: async ({ cwd }) => {
        a.clock.advance(500);
        if (binary) fs.writeFileSync(path.join(cwd, 'unsafe.bin'), Buffer.from('\0' + secret));
        throw Error('401 authentication failed ' + secret);
      } });
    assert.equal(r.failure?.kind, 'auth'); assert.equal(r.runUsage?.ms, 500); assert.equal(r.runSlot, 'default');
    assert.equal(r.patch, undefined); assert.ok(!JSON.stringify(r).includes(secret));
  }
});

test('副本带回多行上游报文的其中一行时拒收补丁', async t => {
  const a = job(t), marker = 'provider-response-fixture';
  const r = await runJob({ ...a, execute: async ({ cwd }) => {
    write(cwd, 'response.txt', marker);
    throw Error('network timeout\n' + marker);
  } });
  assert.equal(r.failure?.kind, 'infra'); assert.equal(r.patch, undefined);
});

test('VPS 的结构化执行者错误只用来识别，不把正文带入失败日志', async () => {
  const { recovery } = require('../flow-recovery.js');
  const lines = [], flow = recovery({ noteUnclassified: (_, text) => lines.push(text) });
  const msg = '401 authentication failed diagnostic-value';
  const state = { executor: 'claude', out: { err: msg } };
  await flow.runSafe(state, async () => {});
  assert.match(state.out.err, /401/);
  assert.ok(!JSON.stringify([lines, state]).includes('diagnostic-value'));
});

test('本人默认 Codex 登录材料中的不透明值不会进入二进制补丁', async t => {
  const a = job(t), raw = 'opaque-codex-fixture';
  write(a.owner, '.codex/auth.json', JSON.stringify({ tokens: { access_token: raw } }));
  const r = await runJob({ ...a, execute: async ({ cwd }) => {
    fs.writeFileSync(path.join(cwd, 'data.bin'), Buffer.from('\0' + raw));
  } });
  assert.equal(r.status, 'failed'); assert.equal(r.patch, undefined);
});

test('坏号的普通文件时间变化不会解除登录封锁，只认登录材料或明确的重新检测', t => {
  const { loginStamp } = require('../../local/node-agent.js');
  const a = job(t), auth = path.join(a.owner, '.codex', 'auth.json');
  const writeLogin = value => write(a.owner, '.codex/auth.json', JSON.stringify({ tokens: { access_token: value } }));
  writeLogin('fixture-login-1');
  const stamp = () => loginStamp(a.dir, 'codex', 'default', true, a.owner);
  const first = stamp();
  fs.utimesSync(auth, new Date(0), new Date(0)); assert.equal(stamp(), first);
  writeLogin('fixture-login-2'); assert.notEqual(stamp(), first);
  assert.ok(!stamp().includes('fixture-login'));
});

test('检查点中输入输出与总 token 矛盾时停止，避免低估余量', t => {
  const { meter, usageFile } = require('../node-protection.js');
  const a = job(t), state = {};
  const file = usageFile(a.dir, a.spec.id);
  fs.writeFileSync(file, JSON.stringify({ ms: 1000, tokens: 5, warned: false, tok: { in: 10, out: 0 } }));
  assert.throws(() => meter(a.dir, a.spec, a.clock, () => {}, state), /记录无效/);
});

test('复检反重力指定的旧登录不借用默认号的登录状态', async t => {
  const a = job(t), { probe } = require('../../local/node-executor.js');
  const host = { windows: true, importAgyDefault() {}, agyLoggedIn: (_home, slot) => slot === 'default' };
  const r = await probe('agy', 'fake', a.dir, a.owner, true, host, async () => ({ code: 0, stdout: Buffer.from('test') }), 'other');
  assert.deepEqual(r, { installed: true, loggedIn: false });
});

test('硬线后进程关闭前读到的 usage 也计入本单和重启检查点', async t => {
  const a = job(t);
  const r = await runJob({ ...a, execute: async ({ state, emit, signal }) => {
    state.tok = { in: 100, out: 0 }; emit({ kind: 'tok', tok: state.tok }); assert.ok(signal.aborted);
    state.tok.out = 7; emit({ kind: 'tok', tok: state.tok });
  } });
  assert.equal(r.runUsage.tokens, 107);
  const { usageFile } = require('../node-protection.js');
  assert.equal(JSON.parse(fs.readFileSync(usageFile(a.dir, a.spec.id))).tokens, 107);
});

test('旧控制面的窗口签名和单次失败语义可以原样交给新节点', async t => {
  const a = fixture(t), s = a.spec;
  const legacyFields = { id: s.id, project: s.project, subdir: s.subdir, mode: s.mode, executor: s.executor,
    model: s.model, effort: s.effort, prompt: s.prompt, verify: s.verify, retries: s.retries,
    timeouts: { runMs: s.timeouts.runMs, verifyMs: s.timeouts.verifyMs }, carry: null };
  const signed = require('node:crypto').createHash('sha256').update(JSON.stringify(legacyFields)).digest('hex');
  assert.equal(proto.specHash(s), signed);
  let calls = 0;
  const r = await runJob({ ...a, spec: { ...s, verify: '' }, execute: async () => { calls++; throw Error('fixture stop'); } });
  assert.equal(calls, 1); assert.equal(r.error, 'fixture stop');
  assert.equal(r.runUsage, undefined); assert.equal(r.failure, undefined);
});

test('节点实际执行入口从下发阈值停止隔离执行者，存回同一副本的补丁', async t => {
  const a = job(t), account = require('../../local/win-box/account.js');
  const executor = require('../../local/node-executor.js');
  t.mock.method(account, 'grant', async () => {}); t.mock.method(account, 'clearVault', async () => {});
  t.mock.method(account, 'asRunner', async (_dir, _cmd, args) => ({ code: 0, stdout: fs.readFileSync(args.at(-1)) }));
  write(a.owner, '.codex/auth.json', JSON.stringify({ tokens: { access_token: 'fake-box-login' } }));
  const modes = ['owner', 'account'];
  if (process.platform === 'linux') modes.push('bwrap');
  for (const mode of modes) {
    const spec = { ...a.spec, id: mode, accountSlot: 'default', timeouts: { ...a.spec.timeouts, idleMs: 60000 } };
    const r = await runJob({ ...a, spec, accountMode: mode === 'account', bwrapMode: mode === 'bwrap',
      execute: async ctx => executor.execute({ ...ctx, launch: async (_cmd, _args, opts) => {
        assert.equal(Boolean(opts.box), mode !== 'owner');
        write(ctx.cwd, 'partial', 'half');
        a.clock.advance(59999); opts.activity();
        a.clock.advance(59999); assert.equal(opts.signal.aborted, false);
        a.clock.advance(1); assert.equal(opts.signal.aborted, true); throw Error('已取消');
      } }) });
    assert.equal(r.failure?.kind, 'infra'); assert.match(r.error, /1 分钟没有输出/);
    assert.ok(r.files.some(f => f.path === 'partial'));
  }
});

test('VPS 的权限拒绝与网关预算拒绝保留原因，去掉被拒命令和报文', async () => {
  const { recovery } = require('../flow-recovery.js');
  const runner = recovery({ picker: { isFree: () => false }, noteUnclassified() {} });
  for (const [state, reason] of [
    [{ executor: 'opencode', out: { err: '有一步要人工确认（fixture-private-command）', denied: true } }, /人工确认/],
    [{ executor: 'opencode', model: 'vpsc/group/mid', out: { err: '网关 key 预算已用完 fixture-private-body' } }, /预算已用完/],
  ]) {
    await assert.rejects(runner.runSafe(state, async () => { throw Error(state.out.err); }), e =>
      reason.test(e.message) && !e.message.includes('fixture-private'));
  }
});

test('流式核对二进制补丁能识别跨块且未对齐的 UTF-16 私密值', () => {
  const { privateDiagnostics } = require('../flow-private-output.js');
  const d = privateDiagnostics(), marker = 'provider-fixture-0123456789';
  d.remember(marker);
  const check = d.scanChunks();
  const bytes = Buffer.from(marker, 'utf16le');
  assert.equal(check(Buffer.concat([Buffer.of(0), bytes.subarray(0, 19)])), false);
  assert.equal(check(bytes.subarray(19)), true);
});

test('同一 Claude 账号换同档备用模型续用原会话', async t => {
  const a = job(t), calls = [];
  const r = await runJob({ ...a, spec: { ...a.spec, executor: 'claude', model: 'one' }, models: ['one','two'],
    execute: async ({ spec, state }) => {
      calls.push([spec.model, state.sid]);
      if (calls.length === 1) { state.sid = 'local-session'; throw Error('model not found'); }
    } });
  assert.equal(r.status, 'ok'); assert.deepEqual(calls, [['one', undefined], ['two', 'local-session']]);
});

test('看起来像凭据的账号标签不能进入新增的心跳及回报字段', () => {
  const slot = 'sk-' + 'fixture'.repeat(3);
  const result = { v: 1, id: 'x', attempt: 1, rounds: 0, status: 'failed', answer: '', files: [], verifies: [], runSlot: slot };
  assert.throws(() => proto.checkResult(result), e => !e.message.includes(slot));
  assert.throws(() => proto.checkHello({ v: 1, node: 'x', version: '1', platform: 'win32', projects: [],
    requiresApproval: true, concurrency: 1, executors: [{ id: 'codex', unavailableSlots: [slot] }] }), e => !e.message.includes(slot));
});

test('执行者非零退出且 stderr 为空时仍交失败及半截改动', async t => {
  const a = job(t), { execute } = require('../../local/node-executor.js');
  const r = await runJob({ ...a, execute: ctx => execute({ ...ctx, launch: async () => {
    write(ctx.cwd, 'half', 'draft');
    return { code: 9, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
  } }) });
  assert.equal(r.status, 'failed'); assert.equal(r.failure?.kind, 'executor');
  assert.ok(r.files.some(f => f.path === 'half'));
});

test('窗口批准的低权限单能开跑，批准签名只留在节点宿主', async t => {
  const a = job(t), account = require('../../local/win-box/account.js');
  const signer = require('../../local/window-sign.js').windowSigner(a.dir);
  const spec = { ...a.spec, accountSlot: 'default' };
  spec.approval = signer.sign({ action: 'node-approve', id: spec.id, specHash: proto.specHash(spec) });
  const project = require('../../local/node-approval.js').accept(a.dir, signer.publicKey, spec, a.config);
  write(a.owner, '.codex/auth.json', JSON.stringify({ tokens: { access_token: 'fixture-sandbox-login' } }));
  t.mock.method(account, 'grant', async () => {});
  t.mock.method(account, 'clearVault', async () => {});
  t.mock.method(account, 'asRunner', async (_, cmd, args) => ({ code: 0, stdout: fs.readFileSync(args.at(-1)) }));
  let executed = false;
  const result = await runJob({ ...a, spec, project, accountMode: true,
    privateText: value => value.includes(spec.approval.signature),
    execute: async ctx => {
      executed = true;
      assert.equal(ctx.spec.approval, undefined);
      write(ctx.cwd, 'change', 'ok');
    } });
  assert.equal(result.status, 'ok', result.error);
  assert.ok(executed);
  assert.deepEqual(result.files.map(f => f.path), ['change']);
});

test('实际执行入口保留完整错误作分诊，并拦截来自 stderr 或结构化错误正文的补丁', async t => {
  const a = job(t), executor = require('../../local/node-executor.js');
  const body = 'fixture-private-upstream-body';
  for (const source of ['stderr', 'structured']) {
    const result = await runJob({ ...a, spec: { ...a.spec, id: source },
      execute: ctx => executor.execute({ ...ctx, launch: async (_, args, opts) => {
        write(ctx.cwd, 'debug', body);
        const msg = source === 'stderr' ? ['401 Unauthorized', body, 'x'.repeat(1500)].join('\n') : '401 Unauthorized';
        if (source === 'structured') opts.line(JSON.stringify({ type: 'error', error: { data: { message: msg, responseBody: body } } }));
        return { code: 1, stdout: Buffer.alloc(0), stderr: Buffer.from(source === 'stderr' ? msg : '') };
      } }) });
    assert.equal(result.failure?.kind, 'auth', source);
    assert.equal(result.patch, undefined, source);
    assert.ok(!JSON.stringify(result).includes(body));
  }
});

test('受保护执行者被终止后仍核对管道中的最后一条用量', async t => {
  const a = job(t), { PassThrough } = require('node:stream');
  const child = Object.assign(new (require('node:events').EventEmitter)(), {
    pid: 17, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
  });
  const file = require.resolve('../../local/node-executor.js'), real = require('node:module').createRequire(file);
  const mod = { exports: {} };
  const fake = { child_process: { spawn: () => child }, '../remote/platform/index.js': {
    processGroup: true, killTree() {
      // 模拟信号送达后、close 之前排空的管道，最后一行没有换行符。
      queueMicrotask(() => { child.stdout.write('{"type":"turn.completed","usage":{"output_tokens":7}}'); child.emit('close', 1); });
    },
  } };
  require('node:vm').compileFunction(fs.readFileSync(file, 'utf8'), ['require','module'])(id => fake[id] || real(id), mod);
  const result = await runJob({ ...a, execute: ctx => {
    const done = mod.exports.execute(ctx);
    child.stdout.write('{"type":"turn.completed","usage":{"input_tokens":100}}\n');
    return done;
  } });
  assert.equal(result.error, '到预算');
  assert.equal(result.runUsage.tokens, 107);
});

test('看门狗拒收私密补丁时保留停单原因，节点重启直接交回终态', async t => {
  const a = job(t), { rememberStop, stoppedResult } = require('../node-protection.js');
  const marker = 'opaque-fixture-' + 'credential-47';
  const r = await runJob({ ...a, privateText: s => s.includes(marker), execute: async ({ cwd }) => {
    write(cwd, 'contact', marker);
    a.clock.advance(a.spec.timeouts.idleMs);
  } });
  assert.equal(r.patch, undefined); assert.equal(r.failure.kind, 'infra');
  assert.match(r.error, /15 分钟没有输出/);
  rememberStop(a.dir, a.spec, a.project, r);
  const replay = stoppedResult(a.dir, { ...a.spec, attempt: 2 }, a.project);
  assert.equal(replay.error, r.error); assert.deepEqual(replay.runUsage, r.runUsage);
});

test('含私密字段的免费限流仍可换模型，私密报文只在本机参与判断', async t => {
  const a = job(t, { executor: 'opencode', model: 'p/first-free' }), calls = [];
  const marker = 'opaque-fixture-session';
  const r = await runJob({ ...a, privateText: s => s.includes(marker), models: ['p/second-free'],
    execute: async ({ spec, state }) => {
      calls.push(spec.model);
      if (calls.length === 1) { state.sid = 'session'; throw Error('429 ' + marker); }
      assert.equal(state.sid, 'session');
    } });
  assert.equal(r.status, 'ok', r.error);
  assert.deepEqual(calls, ['p/first-free','p/second-free']);
  assert.ok(!JSON.stringify(r).includes(marker));
});

test('受保护的本人节点起点验收和轮末验收也交给整树收尾的助手', async t => {
  const a = job(t), launches = [];
  const r = await runJob({ ...a, spec: { ...a.spec, verify: 'node check.js' }, execute: async () => {},
    verifyRun: async (_, args, opts) => {
      launches.push(opts.ownerJob);
      return { code: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
    } });
  assert.equal(r.status, 'ok', r.error);
  assert.deepEqual(launches, [a.dir, a.dir]);
});

test('Windows 本人助手接收完整验收命令，由助手保留 cmd 的原有引号', async () => {
  const file = require.resolve('../../local/node-executor.js'), real = require('node:module').createRequire(file);
  const { PassThrough } = require('node:stream');
  const child = Object.assign(new (require('node:events').EventEmitter)(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
  });
  const cmd = '"node "a b.js""';
  let started;
  const fake = { child_process: { spawn(bin, args, opts) {
    started = { bin, args, opts }; queueMicrotask(() => child.emit('close', 0)); return child;
  } }, '../remote/platform/index.js': { windows: true, processGroup: false },
    './win-box/account.js': { compile: async () => {}, helper: () => 'helper.exe' } };
  const mod = { exports: {} };
  require('node:vm').compileFunction(fs.readFileSync(file, 'utf8'), ['require','module'])(id => fake[id] || real(id), mod);
  await mod.exports.run('cmd.exe', ['/d','/s','/c',cmd], { ownerJob: 'state', cwd: 'work', rawCmd: true, env: {} });
  assert.deepEqual(Array.from(started.args), ['--owner-job','--cwd','work','--cmd','--','cmd.exe','/d','/s','/c',cmd]);
  assert.equal(started.opts.windowsVerbatimArguments, false);
});
test('写任务执行者跑过、最后没成：副本在本机保留 24 小时，节点日志记位置、报错原文不动；取消的不留', async t => {
  const a = job(t), logs = [];
  const r = await runJob({ ...a, spec: { ...a.spec, id: 'failrun' }, log: s => logs.push(s),
    execute: async ({ cwd }) => { fs.writeFileSync(path.join(cwd, 'half.txt'), '做了一半\n'); throw Error('执行者中途出错'); } });
  assert.equal(r.status, 'failed');
  assert.ok(!/保留/.test(r.error));
  assert.ok(logs.some(s => /工作副本在本机保留 24 小时/.test(s)));
  const kept = path.join(a.dir, 'kept'), names = fs.readdirSync(kept);
  assert.equal(names.length, 1);
  assert.equal(fs.readFileSync(path.join(kept, names[0], 'copy', 'half.txt'), 'utf8'), '做了一半\n');
  const ctrl = new AbortController();
  const c = await runJob({ ...a, spec: { ...a.spec, id: 'cancelrun' }, signal: ctrl.signal,
    execute: async ({ cwd }) => { fs.writeFileSync(path.join(cwd, 'half.txt'), 'x\n'); ctrl.abort(); throw Error('已取消'); } });
  assert.equal(c.status, 'cancelled');
  assert.equal(fs.readdirSync(kept).length, 1);
});
test('补丁新增行像邮箱：照常交补丁、VPS 标出位置；当单凭据原文才拒收且副本不留；保留目录到期清扫', async t => {
  const { styleWhere } = require('../flow-private-output.js');
  const a = job(t), marker = 'runner' + '@' + 'example.invalid', cred = 'opaque-fixture-' + 'credential-58';
  const r = await runJob({ ...a, spec: { ...a.spec, id: 'style' },
    execute: async ({ cwd }) => { fs.writeFileSync(path.join(cwd, 'note.txt'), 'ok\nmail ' + marker + '\n'); } });
  assert.equal(r.status, 'ok', r.error); assert.ok(r.patch);
  assert.deepEqual(styleWhere(Buffer.from(r.patch, 'base64').toString()), ['note.txt 第 2 行']);
  const x = await runJob({ ...a, spec: { ...a.spec, id: 'exact' }, privateText: s => s.includes(cred),
    execute: async ({ cwd }) => { fs.writeFileSync(path.join(cwd, 'note.txt'), 'ok\nkey ' + cred + '\n'); } });
  assert.equal(x.status, 'failed'); assert.equal(x.patch, undefined);
  assert.match(x.error, /补丁含当单凭据原文/);
  assert.ok(!JSON.stringify(x).includes(cred));
  assert.ok(!fs.existsSync(path.join(a.dir, 'kept')) || !fs.readdirSync(path.join(a.dir, 'kept')).length);
  // 保留目录的到期清扫（keepCopy 现在只为样式类拦截预留）
  const fake = path.join(a.dir, 'kept', 'old-1-' + (Date.now() - 2 * 864e5));
  fs.mkdirSync(fake, { recursive: true });
  const fresh = path.join(a.dir, 'kept', 'new-1-' + Date.now());
  fs.mkdirSync(fresh, { recursive: true });
  await sweepKept(a.dir); assert.deepEqual(fs.readdirSync(path.join(a.dir, 'kept')), [path.basename(fresh)]);
});