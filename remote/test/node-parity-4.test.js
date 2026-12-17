'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const settings = require('../../local/node-config.js');
const { execute } = require('../../local/node-executor.js');
const { fixture, write } = require('./helpers/home-node.js');
const { runJob } = require('../../local/node-work.js');

test('A1 代理只下发给选定执行者，在回环绕过代理，设置只写不回显', async t => {
  const a = fixture(t), url = 'http://fixture:' + 'peer-value' + '@' + 'proxy.invalid:3128';
  const config = { ...a.config, executors: { ...a.config.executors, opencode: { ...a.config.executors.opencode, proxy: url } } };
  settings.save(a.dir, config);
  const control = require('../../local/node-console.js').controller(a.dir);
  assert.ok(!JSON.stringify(control.status()).includes('peer-value'));
  await control.action({ action: 'save', config: control.status().config });
  assert.equal(settings.read(a.dir).executors.opencode.proxy, url);
  const runs = [];
  for (const box of [undefined, { vars: {} }]) {
    await execute({ ...a, config, box, spec: { ...a.spec, executor: 'opencode' }, state: {}, cwd: a.root, prompt: 'test',
      proxySource: { no_proxy: 'example.invalid' }, gateway: { alias: 'fixture', config: '{"provider":{}}' }, emit() {},
      launch: async (bin, args, opts) => { runs.push(opts); return { code: 0, stdout: Buffer.alloc(0) }; } });
  }
  for (const opts of runs) {
    const env = opts.box ? require('../../local/win-box/account.js').boxEnv(opts.env, opts.box.includeProxy) : opts.env;
    assert.equal(env.HTTPS_PROXY, url);
    assert.match(env.NO_PROXY, /127\.0\.0\.1/);
    assert.match(env.NO_PROXY, /example\.invalid/);
    assert.ok(!JSON.stringify(opts.box || {}).includes('peer-value'));
  }
  assert.deepEqual(require('../../local/win-box/account.js').boxEnv({ HTTPS_PROXY: url }, false), {});
  const { proxyEnv } = settings;
  assert.deepEqual(proxyEnv('', {}, false), {});
  assert.equal(proxyEnv('', { https_proxy: 'http://inherited.invalid' }, false).https_proxy, 'http://inherited.invalid');
  await control.action({ action: 'save', config: { ...config, executors: { ...config.executors, opencode: { bin: config.executors.opencode.bin, proxy: '' } } } });
  assert.ok(!settings.read(a.dir).executors.opencode.proxy);
});

test('A1 旧单回执、事件和二进制补丁也拦截代理凭据', async t => {
  const a = fixture(t), value = 'proxy-' + 'fixture-value';
  a.config.executors.codex.proxy = 'http://fixture:' + value + '@' + 'proxy.invalid';
  const events = [];
  const result = await runJob({ ...a, spec: { ...a.spec, verify: '' }, emit: e => events.push(e), execute: async ({ cwd, emit }) => {
    write(cwd, 'binary.dat', Buffer.from('\0' + value));
    emit({ kind: 'answer', text: value });
  } });
  assert.equal(result.status, 'failed');
  assert.ok(!result.patch);
  assert.ok(!JSON.stringify([events, result]).includes(value));
});

test('A2 手动睡眠跨过硬线和无输出时限，醒来继续按清醒时间计费', async t => {
  const a = fixture(t);
  let wall = 100, awake = 0;
  const clock = { now: () => wall, awake: () => awake, set() {}, clear() {} };
  const spec = { ...a.spec, budget: { hardMs: 10000, warnMs: 8000 }, timeouts: { idleMs: 5000 } };
  const meter = require('../node-protection.js').meter(a.dir, spec, clock, () => {}, {});
  try {
    await meter.run(async (signal, activity, tick) => {
      awake += 1000; wall += 3601000; tick();
      assert.equal(signal.aborted, false);
      assert.equal(meter.usage.ms, 1000);
      awake += 4000; wall += 4000; tick();
      assert.ok(signal.aborted);
    });
  } catch (e) { assert.match(e.message, /没有输出/); }
  assert.equal(meter.usage.ms, 5000);
});

test('A2 空闲防睡只覆盖在途单，关闭仍计量，异常也释放', async () => {
  const { withJobPower } = require('../../local/node-work.js');
  for (const preventIdleSleep of [undefined, false]) {
    const calls = [];
    const power = async hold => { calls.push(hold); return { awake: () => 17, close() { calls.push('close'); } }; };
    await assert.rejects(withJobPower({ preventIdleSleep }, power, async awake => {
      assert.equal(awake(), 17); throw Error('结束');
    }), /结束/);
    assert.deepEqual(calls, [preventIdleSleep !== false, 'close']);
  }
});

test('A3 副本配置独立；纯换行给提示，内容改动和二进制仍入补丁', async t => {
  const a = fixture(t), messages = [];
  const real = name => a.git('config', '--local', name);
  a.git('config', 'core.longpaths', 'false');
  let copyConfig;
  const result = await runJob({ ...a, spec: { ...a.spec, verify: '' }, log: msg => messages.push(msg),
    emit: item => messages.push(item.text), execute: async ({ cwd }) => {
      const git = key => require('child_process').execFileSync('git', ['config', '--local', '--get', key], { cwd,
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
      write(cwd, '原名.txt', '字节原样\n');
      write(cwd, '保留.txt', '新内容\n');
      copyConfig = ['core.autocrlf', 'core.longpaths'].map(git);
    } });
  assert.deepEqual(copyConfig, ['false', 'true']);
  assert.equal(result.status, 'ok', result.error);
  assert.deepEqual(result.files.map(f => f.path), ['保留.txt']);
  assert.match(messages.join(' '), /换行.*原名.txt/);
  assert.equal(real('core.longpaths'), 'false');
});

test('A10 启动自检分项列修复提示，缺一个执行者不影响其他执行者', async t => {
  const a = fixture(t);
  const { startupChecks } = require('../../local/node-agent.js');
  const checks = Object.fromEntries(settings.ids.map(id => [id, { installed: true }]));
  const deps = { runtime: '22.12.0', git: async () => true };
  assert.deepEqual(await startupChecks(checks, null, deps), []);
  const issues = await startupChecks({ ...checks, claude: { installed: false } }, { items: [{ label: '助手编译', ok: false }] },
    { runtime: '22.11.1', git: async () => false });
  assert.deepEqual(issues, ['runtime', 'git', 'compiler', 'claude']);
  assert.ok(checks.codex.installed);
  const proto = require('../node-proto.js');
  const hello = { v: 1, node: 'n', version: 'v18', platform: 'linux', concurrency: 1, requiresApproval: true, executors: [], projects: [] };
  proto.checkHello(hello);
  proto.checkHello({ ...hello, issues });
  assert.throws(() => proto.checkHello({ ...hello, issues: ['untrusted text'] }));
});

test('A11 带空格和中文的 PATH、执行者、状态、副本、验收和补丁路径', async t => {
  const a = fixture(t);
  const { searchDirs } = settings;
  assert.deepEqual(searchDirs('"C:\\Users\\Ada Lee\\工具";C:\\Windows', path.win32), ['C:\\Users\\Ada Lee\\工具', 'C:\\Windows']);
  const dir = path.join(a.temp, '状态 目录'), root = path.join(a.temp, '项目 目录');
  fs.mkdirSync(dir); fs.renameSync(a.root, root);
  const owner = path.join(a.temp, '用户 Ada Lee');
  fs.mkdirSync(owner);
  const project = { ...a.project, path: root };
  const options = { ...a, dir, owner, project, config: { ...a.config, projects: [project] }, spec: { ...a.spec, verify: '' } };
  const { boxed } = require('../../local/win-box/account.js');
  const { command } = require('../platform/win32.js');
  const script = '"C:\\用户 Ada Lee\\工具.exe" "中文 参数"';
  const [bin, args] = command(script);
  const result = await runJob({ ...options, execute: async ({ cwd, state }) => {
    const argv = boxed(dir, cwd, {}, bin, args, true)[1];
    assert.deepEqual(argv, ['--cwd', cwd, '--cmd', '--', bin, '/d', '/s', '/c', '"' + script + '"']);
    const configured = { executors: { codex: { bin: path.join(owner, '程序 cli.js') } } };
    await execute({ ...options, spec: options.spec, cwd, config: configured, state, prompt: '中文 内容', emit() {},
      launch: async (program, argv, opts) => {
        assert.equal(program, configured.executors.codex.bin); assert.equal(opts.cwd, cwd);
        assert.equal(argv[argv.indexOf('-C') + 1], cwd); write(cwd, '改动 文件.txt', '完成');
        return { code: 0, stdout: Buffer.alloc(0) };
      } });
  } });
  assert.equal(result.status, 'ok', result.error);
  const { remember, applyJob } = require('../../local/node-apply.js');
  remember(dir, options.spec, project, result);
  assert.ok((await applyJob(dir, { ...options.spec, ...result, commitMsg: '路径检查' }, options.config)).ok);
  assert.equal(fs.readFileSync(path.join(root, '改动 文件.txt'), 'utf8'), '完成');
});

test('B1 文件清单区分缺件和改动，CRLF 与 LF 一致，旧节点没有版本也可报到', t => {
  const a = fixture(t), { digestFiles, codeVersion, localDigest } = require('../node-code.js');
  const files = ['a.js', 'b.js'];
  write(a.temp, 'a.js', 'program\n'); write(a.temp, 'b.js', 'work\n');
  const version = digestFiles(a.temp, files);
  write(a.temp, 'a.js', 'program\r\n'); assert.equal(digestFiles(a.temp, files), version);
  fs.unlinkSync(path.join(a.temp, 'a.js')); assert.notEqual(digestFiles(a.temp, files), version);
  assert.equal(localDigest(), require('../node-code-reference.json'));
  assert.match(codeVersion(), /^[a-f0-9]{64}$/);
  const proto = require('../node-proto.js');
  const hello = { v: 1, node: 'n', platform: 'linux', version: 'runtime', requiresApproval: false, concurrency: 1, executors: [], projects: [] };
  proto.checkHello(hello); proto.checkHello({ ...hello, codeVersion: version });
  assert.throws(() => proto.checkHello({ ...hello, codeVersion: 'invalid' }));
});

test('B2 Linux 每次启动沙箱有独立限额，原命令和隔离参数逐字保留', () => {
  const { limitCommand } = require('../platform/linux.js');
  const argv = ['--unshare-net', '--', 'fixture'];
  const [bin, limited] = limitCommand('bwrap', argv, { memoryMiB: 8192, cpuSeconds: 20000, processes: 256 });
  assert.equal(path.basename(bin), 'prlimit');
  assert.deepEqual(limited, ['--as=8589934592', '--cpu=20000:20001', '--nproc=256', '--', 'bwrap', ...argv]);
  // 默认不限地址空间（WebAssembly 先占大量虚拟地址，限了会误伤正常单）
  assert.deepEqual(limitCommand('bwrap', argv)[1], ['--cpu=86400:86401', '--nproc=2048', '--', 'bwrap', ...argv]);
  const [, args] = limitCommand('bwrap', argv);
  assert.ok(!args.some(a => a.startsWith('--as=')));
  assert.deepEqual(args.slice(-3), argv);
  assert.throws(() => limitCommand('bwrap', argv, { processes: -1 }));
  assert.equal(require('../platform/linux.js').limitFailure(152, ''), '执行者达到 CPU 时间上限');
});

const oldHello = { v: 1, node: 'worker', version: 'runtime', platform: 'linux', concurrency: 1, requiresApproval: false,
  executors: [{ id: 'codex' }], projects: [{ id: 'demo', label: '项目', path: '/demo' }] };
async function controlNode(t, deps = {}) {
  const a = fixture(t), rows = [];
  const control = require('../flow-nodes.js')({ dir: a.dir, jobs: () => rows, local: () => ({ name: 'vps' }), log() {},
    applySpec: j => j, makeSpec: j => ({ id: j.id }), save: () => true, beat() {}, ...deps });
  await control.register({ action: 'add', name: 'worker' });
  const post = (route, body) => control.handle('worker', '/node/' + route, body);
  await post('hello', oldHello);
  return { ...a, rows, control, post };
}

test('B3 水位不足时只停领新单，空间恢复后原排队单还能领', async t => {
  const a = await controlNode(t);
  a.rows.push({ id: 'queued', node: 'worker', project: 'demo', executor: 'codex', status: 'queued' });
  const poll = disk => a.post('poll', { v: 1, running: [], disk });
  let reply = await poll({ free: 100, minimum: 101 });
  assert.deepEqual(reply.jobs, []);
  assert.deepEqual(a.control.describe('worker').disk, { free: 100, minimum: 101 });
  assert.equal(a.rows[0].status, 'queued');
  reply = await poll({ free: 101, minimum: 101 });
  assert.deepEqual(reply.jobs.map(j => j.id), ['queued']);
});

test('B3 周期清理只清已提交的过期补丁回执，未交回的记录保留', async t => {
  const a = fixture(t), old = Date.now() - 60 * 864e5;
  const record = committed => {
    const name = (committed ? 'a' : 'b').repeat(64) + '.json';
    const file = path.join(a.dir, 'node-results', name);
    write(a.dir, 'node-results/' + name, JSON.stringify(committed ? { commit: 'a'.repeat(40) } : { applying: true }));
    fs.utimesSync(file, old / 1000, old / 1000); return file;
  };
  const done = record(true), pending = record(false);
  await require('../../local/node-work.js').sweepIdle(a.dir, Date.now());
  assert.equal(fs.existsSync(done), false); assert.ok(fs.existsSync(pending));
});

test('A4 充足空间照常领；个人节点默认只报告，可开阈值；空间查询失败不阻塞', async t => {
  const a = fixture(t), { diskSpace } = require('../../local/node-work.js');
  let measured;
  const fake = async root => { measured = root; return { bavail: 3 * 1024 ** 2, bsize: 1024 }; };
  const { minimumDisk } = settings;
  for (const [c, minimum] of [[{}, 0], [{ isolation: 'bwrap' }, 2], [{ diskGuard: true }, 2],
    [{ diskGuard: true, diskGiB: 1.5 }, 1.5], [{ isolation: 'bwrap', diskGuard: false }, 0]]) {
    const reading = await diskSpace(a.dir, minimumDisk(c), fake);
    assert.equal(reading.minimum, minimum * 1024 ** 3);
    assert.ok(reading.free >= reading.minimum);
    assert.equal(measured, path.join(a.dir, 'work'));
  }
  assert.equal(await diskSpace(a.dir, 1, async () => { throw Error(); }), undefined);
  assert.throws(() => settings.validate({ ...a.config, diskGiB: -1 }, a.dir));
});

test('A7 合入受占用时先撤回已落地的文件，只重试本单；持续占用时显示登记的文件名', async t => {
  const a = fixture(t), { applyJob, remember } = require('../../local/node-apply.js');
  const spec = { ...a.spec, verify: '' };
  const result = await runJob({ ...a, spec, execute: async ({ cwd }) => {
    write(cwd, '第一.txt', 'done'); write(cwd, '第二.txt', 'done');
  } });
  remember(a.dir, spec, a.project, result);
  const req = { ...spec, ...result, commitMsg: '合入修改' };
  let count = 0;
  const busy = async root => {
    count++;
    assert.ok(!fs.existsSync(path.join(root, '第一.txt')));
    write(root, '第一.txt', 'done');
    throw Object.assign(Error('busy'), { code: 'EBUSY', path: path.join(root, '第二.txt') });
  };
  const failed = await applyJob(a.dir, req, a.config, undefined, { apply: busy, wait: async () => {} });
  assert.equal(failed.ok, false); assert.equal(count, 3);
  assert.match(failed.error, /第二.txt.*关闭.*重试/);
  assert.ok(!fs.existsSync(path.join(a.root, '第一.txt')));
  assert.equal(a.git('diff', '--cached', '--name-only'), '');
  assert.ok((await applyJob(a.dir, req, a.config)).ok);
});

test('A8 自启跟随现有设置，只有显式操作才登记或撤销；重启重派复用已完成回执', async t => {
  const a = fixture(t), calls = [];
  const controller = require('../../local/node-console.js').controller(a.dir, () => 0, undefined, undefined,
    { schedule: async (on, dir) => calls.push([on, dir]) });
  controller.status();
  await controller.action({ action: 'save', config: controller.status().config });
  assert.deepEqual(calls, []);
  for (const on of [true, false]) await controller.action({ action: 'logon', on });
  assert.deepEqual(calls, [[true, a.dir], [false, a.dir]]);
  const protection = require('../node-protection.js'), result = { v: 1, id: a.spec.id, attempt: 1, status: 'ok',
    answer: '完成', files: [], verifies: [], rounds: 1 };
  protection.rememberResult(a.dir, a.spec, a.project, result);
  assert.equal(protection.stoppedResult(a.dir, { ...a.spec, attempt: 2 }, a.project).answer, '完成');
  assert.equal(protection.stoppedResult(a.dir, { ...a.spec, prompt: '改题' }, a.project), undefined);
  protection.acknowledged(a.dir, a.spec.id);
  assert.equal(protection.stoppedResult(a.dir, a.spec, a.project), undefined);
});

test('B4 执行节点离线十分钟提醒一次，恢复提醒一次；个人节点默认安静', async t => {
  let time = 1000;
  const notices = [];
  const a = await controlNode(t, { now: () => time, notifyNode: (name, online) => notices.push([name, online]) });
  time += 601000; await a.control.tick(); assert.deepEqual(notices, []);
  await a.post('hello', { ...oldHello, sandboxed: 'bwrap' });
  time += 599999; await a.control.tick(); assert.deepEqual(notices, []);
  time += 2; await a.control.tick(); await a.control.tick();
  assert.deepEqual(notices, [['worker', false]]);
  await a.post('poll', { v: 1, running: [] }); await a.control.tick();
  assert.deepEqual(notices, [['worker', false], ['worker', true]]);
});

test('B5 只有登记窗口可发起执行机设备登录，只有该窗口能解开一次性用户码', async t => {
  const a = await controlNode(t);
  const own = { action: 'login-codex', name: 'worker', windowProof: { key: 'owner' } };
  const { privateWrite } = require('../platform/index.js');
  privateWrite(path.join(a.dir, 'nodes', 'worker.owner'), JSON.stringify('owner'));
  await assert.rejects(a.control.register(own));
  await a.post('hello', { ...oldHello, sandboxed: 'bwrap', deviceLogin: true });
  await assert.rejects(a.control.register({ ...own, windowProof: { key: 'other' } }));
  const crypto = require('node:crypto');
  const pair = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  own.loginPublic = pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  const { id } = await a.control.register(own);
  const poll = await a.post('poll', { v: 1, running: [] });
  assert.equal(poll.loginId, id);
  const userCode = ['WXYZ','12345'].join('-');
  await assert.rejects(a.post('login-status', { v: 1, id, code: userCode }));
  const { sealDeviceCode } = require('../../local/node-executor.js');
  const sealed = sealDeviceCode(poll.loginPublic, userCode);
  await a.post('login-status', { v: 1, id, sealed });
  const response = await a.control.register({ ...own, action: 'login-status' });
  assert.ok(!JSON.stringify(response).includes(userCode));
  assert.equal(crypto.privateDecrypt({ key: pair.privateKey, oaepHash: 'sha256' },
    Buffer.from(response.sealed, 'base64')).toString(), userCode);
  assert.ok(!JSON.stringify(a.control.describe('worker')).includes(userCode));
  assert.ok(!fs.readFileSync(path.join(a.dir, 'nodes', 'worker.json'), 'utf8').includes(userCode));
  await a.post('login-status', { v: 1, id, status: 'done' });
  assert.deepEqual(await a.control.register({ ...own, action: 'login-status' }), { status: 'done' });
  const { deviceLogin } = require('../../local/node-executor.js'), observed = [];
  await deviceLogin('fixture', a.dir, undefined, code => observed.push(code), async (_bin, argv, opts) => {
    assert.deepEqual(argv, ['login', '--device-auth']);
    opts.onText('private raw response\nhttps://auth.openai.com/codex/device\n');
    opts.onText(userCode.slice(0, 3)); opts.onText(userCode.slice(3) + '\n');
    return { code: 0 };
  });
  assert.deepEqual(observed, [userCode]);
});

test('C1 用收到心跳时的控制面时钟算双向偏差；旧节点没有时间字段', async t => {
  const at = 1000000, a = await controlNode(t, { now: () => at });
  assert.equal(a.control.describe('worker').clockOffsetMs, undefined);
  for (const offset of [30000, 30001, -30001, 0]) {
    await a.post('poll', { v: 1, running: [], nodeTime: at + offset });
    assert.equal(a.control.describe('worker').clockOffsetMs, offset);
  }
  await assert.rejects(a.post('poll', { v: 1, running: [], nodeTime: 'invalid' }));
});

test('C2 版本只带数字，差距或维护者列出的问题版本只提示，旧节点照常登记', async t => {
  const a = fixture(t), { probe } = require('../../local/node-executor.js');
  const launch = async (_bin, args) => ({ code: 0, stdout: Buffer.from(args[0] === '--version' ? 'codex-cli 0.123.4\n' : '') });
  const status = await probe('codex', 'fixture', a.dir, a.temp, false, {}, launch);
  assert.equal(status.version, '0.123.4'); assert.ok(status.loggedIn);
  const { versionIssues } = require('../node-proto.js');
  assert.deepEqual(versionIssues({}, {}, {}), []);
  assert.deepEqual(versionIssues({ codex: '0.123.4' }, { codex: '0.123.5' }, {}), []);
  assert.deepEqual(versionIssues({ codex: '0.123.4' }, { codex: '0.128.0' }, {}), ['codex']);
  assert.deepEqual(versionIssues({ codex: '0.123.4' }, {}, { codex: ['0.123.4'] }), ['codex']);
  assert.throws(() => require('../node-proto.js').checkHello({ ...oldHello, executorVersions: { codex: 'raw login output' } }));
});

test('A5 默认不开降优先级和活动时限流，显式启用才读用户活动状态', async t => {
  const a = fixture(t), cfg = settings.validate(a.config, a.dir);
  const { intake } = require('../../local/node-agent.js');
  let probes = 0; const sample = async () => { probes++; return { interactive: true }; };
  assert.equal(await intake(cfg, sample), undefined); assert.equal(probes, 0); assert.ok(!cfg.lowerPriority);
  assert.equal(await intake({ ...cfg, fewerWhenActive: true }, sample), 'interactive');
  assert.equal(await intake({ ...cfg, fewerWhenActive: true }, async () => ({})), undefined);
  assert.equal(settings.validate({ ...a.config, lowerPriority: true }, a.dir).lowerPriority, true);
});

test('A6 默认拔电照常领；显式暂停只拦新单和闲时单，已有单续租', async t => {
  const { intake } = require('../../local/node-agent.js');
  const battery = async () => ({ battery: true, interactive: true });
  assert.equal(await intake({}, battery), undefined);
  assert.equal(await intake({ pauseOnBattery: true, fewerWhenActive: true }, battery), 'battery');
  const a = await controlNode(t);
  a.rows.push({ id: 'live', status: 'running', node: 'worker', nodeAttempt: 1 });
  for (const idle of [false, true]) a.rows.push({ id: String(idle), project: 'demo', executor: 'codex', node: 'worker', status: 'queued', idle });
  await a.post('hello', { ...oldHello, concurrency: 3 });
  const r = await a.post('poll', { v: 1, intake: 'battery', running: [{ id: 'live', attempt: 1 }] });
  assert.deepEqual(r.jobs, []); assert.deepEqual(r.cancel, []); assert.ok(a.rows[0].leaseAt);
});

test('A9 仅明确的病毒拦截错误提供安全中心提示，普通权限不足保持原错误', () => {
  const { antivirusHint } = require('../platform/win32.js');
  assert.equal(antivirusHint({ code: 'EPERM', message: 'access denied' }), undefined);
  const msg = antivirusHint({ message: 'operation failed 0x800700e1 (fixture private output)' });
  assert.match(msg, /保护历史记录/); assert.match(msg, /排除项/);
  assert.ok(!msg.includes('fixture'));
});

test('B6 按标签在同项目且通过沙箱检测的执行机间分摊；旧节点没有标签', async t => {
  const a = await controlNode(t);
  assert.throws(() => a.control.pickTagged('build', 'demo', 'codex'));
  await a.post('hello', { ...oldHello, tags: ['build'], sandboxed: 'bwrap' });
  await a.control.register({ action: 'add', name: 'two' });
  const second = { ...oldHello, node: 'two', tags: ['build'], sandboxed: 'bwrap' };
  await a.control.handle('two', '/node/hello', second);
  a.rows.push({ id: 'busy', node: 'worker', status: 'running' });
  assert.equal(a.control.pickTagged('build', 'demo', 'codex'), 'two');
  await a.control.handle('two', '/node/hello', { ...second, projects: [{ ...oldHello.projects[0], allowedExecutors: ['claude'] }] });
  assert.equal(a.control.pickTagged('build', 'demo', 'codex'), 'worker');
  await a.control.handle('two', '/node/hello', { ...oldHello, node: 'two', tags: ['build'], requiresApproval: true });
  assert.equal(a.control.pickTagged('build', 'demo', 'codex'), 'worker');
  assert.throws(() => a.control.pickTagged('build', 'wrong', 'codex'));
  assert.throws(() => require('../node-proto.js').checkHello({ ...oldHello, tags: ['bad label'] }));
});

test('B1 更新须执行机确认空闲，传包时停止发新单；旧节点和个人节点不能更新', async t => {
  const a = await controlNode(t);
  const proof = { key: 'owner' };
  require('../platform/index.js').privateWrite(path.join(a.dir, 'nodes', 'worker.owner'), JSON.stringify(proof.key));
  const manage = (action, id) => a.control.register({ action, name: 'worker', updateId: id, windowProof: proof });
  await assert.rejects(manage('update-begin'));
  await a.post('hello', { ...oldHello, sandboxed: 'bwrap', canUpdate: true });
  const request = await manage('update-begin');
  a.rows.push({ id: 'queued', project: 'demo', node: 'worker', executor: 'codex', status: 'queued' });
  const reply = await a.post('poll', { v: 1, running: [] });
  assert.deepEqual(reply.jobs, []); assert.equal(reply.updateId, request.updateId);
  await a.post('update-ready', { v: 1, updateId: request.updateId });
  assert.equal((await manage('update-status', request.updateId)).ready, true);
  await manage('update-end', request.updateId);
  assert.equal((await a.post('poll', { v: 1, running: [] })).jobs.length, 1);
});

test('R1211-B14 节点程序包解到空目录后能独立加载入口和空闲更新模块', t => {
  const a = fixture(t), pkg = require('../node-code.js').archive();
  const dir = path.join(a.temp, 'isolated');
  fs.mkdirSync(dir);
  require('../platform/worker-update.js').unpack(dir, pkg.bytes, pkg.sha256);
  assert.equal(typeof require(path.join(dir, 'local/node-agent.js')).agent, 'function');
  assert.equal(typeof require(path.join(dir, 'local/agy-update.js')).keeper, 'function');
  assert.equal(require(path.join(dir, 'remote/node-code.js')).codeVersion(), pkg.version);
});

test('R1211-B14 节点包守卫查入口可达的间接和条件依赖，兼容省略 js 后缀与循环引用', () => {
  const { missingWorkerFiles } = require('../../tools/guard.js');
  const files = {
    'local/node-agent.js': "require('./helper'); require('path')",
    'local/helper.js': "require('../remote/a.js'); if (on) require('./optional.js');",
    'remote/a.js': "require('../local/helper.js')",
  };
  assert.deepEqual(missingWorkerFiles(new Set(Object.keys(files)), f => files[f]), ['local/optional.js']);
});

test('B1 先验包再停服务，新版启动或报到失败自动重新启动上一版', async t => {
  const a = fixture(t), update = require('../platform/worker-update.js');
  const pkg = require('../node-code.js').archive();
  const staged = path.join(a.temp, 'staged');
  fs.mkdirSync(staged);
  assert.throws(() => update.unpack(staged, pkg.bytes, '0'.repeat(64)), /校验/);
  assert.deepEqual(fs.readdirSync(staged), []);
  update.unpack(staged, pkg.bytes, pkg.sha256);
  assert.ok(fs.existsSync(path.join(staged, 'local/node-agent.js')));
  const live = path.join(a.temp, 'live'), previous = path.join(a.temp, 'previous');
  fs.mkdirSync(live); write(live, 'marker', 'previous');
  const calls = [];
  await assert.rejects(update.activate({ live, staged, previous, idle: async () => true, service: async verb => calls.push(verb),
    healthy: async () => false }), /回退/);
  assert.deepEqual(calls, ['stop','start','stop','start']);
  assert.equal(fs.readFileSync(path.join(live, 'marker'), 'utf8'), 'previous');
  const again = path.join(a.temp, 'new'); fs.mkdirSync(again);
  await assert.rejects(update.activate({ live, staged: again, previous, idle: async () => false, service: () => calls.push('unexpected') }), /空闲/);
  assert.equal(calls.length, 4);
});

test('B5 浏览器登录由窗口指定节点与执行者，个人节点和错误节点均不能使用登录凭单', async t => {
  const a = await controlNode(t);
  const proof = { key: 'owner' };
  const open = executor => a.control.register({ action: 'login-browser', name: 'worker', executor, windowProof: proof });
  require('../platform/index.js').privateWrite(path.join(a.dir, 'nodes', 'worker.owner'), JSON.stringify(proof.key));
  await assert.rejects(open('claude'));
  await a.post('hello', { ...oldHello, sandboxed: 'bwrap', browserLogin: true });
  const { id } = await open('claude');
  const reply = await a.post('poll', { v: 1, running: [] });
  assert.deepEqual(reply.browserLogin, { id, executor: 'claude', slot: 'default' });
  const { officialLogin } = require('../../local/node-cli.js');
  for (const [executor, argv] of [['claude',['auth','login']],['opencode',['auth','login']],['codex',['login']],['agy',[]]]) {
    const request = { id, executor, slot: 'default', until: Date.now() + 60000 };
    write(a.dir, 'browser-login.json', JSON.stringify(request));
    const envs = [];
    const run = async (bin, args, opts) => { assert.deepEqual(args, argv); envs.push(opts.env); };
    await assert.rejects(officialLogin(a.dir, 'other', run));
    await officialLogin(a.dir, id, run); assert.equal(envs.length, 1);
    assert.equal(envs[0].DISPLAY, ''); assert.equal(envs[0].BROWSER, 'true');
    await assert.rejects(officialLogin(a.dir, id, run));
  }
});

test('B1 窗口核对版本后才传包，健康检查成功保留可用新版与上一版', async t => {
  const a = fixture(t), code = require('../node-code.js'), update = require('../platform/worker-update.js');
  const calls = [], version = code.codeVersion();
  let reference = version;
  const control = require('../../local/node-console.js').controller(a.dir, null, async (_path, request) => {
    calls.push(request.action);
    return request.action === 'update-begin' ? { updateId: 'id', version: reference } : { ready: true };
  }, null, { transfer: async (host, request) => {
    assert.equal(host, 'worker'); assert.equal(request.version, version);
    calls.push('transfer');
  } });
  const intent = { action: 'update-worker', name: 'demo', host: 'worker' };
  assert.deepEqual(await control.action(intent), { ok: true });
  assert.deepEqual(calls.splice(0), ['update-begin','update-status','transfer','update-end']);
  reference = '0'.repeat(64);
  await assert.rejects(control.action(intent), /版本不一致/);
  assert.deepEqual(calls.splice(0), ['update-begin','update-end']);
  const live = path.join(a.temp, 'live'), staged = path.join(a.temp, 'staged'), previous = path.join(a.temp, 'previous');
  fs.mkdirSync(live); fs.mkdirSync(staged); write(live, 'build', 'old'); write(staged, 'build', 'new');
  await update.activate({ live, staged, previous, idle: () => true, service: action => calls.push(action),
    healthy: () => fs.readFileSync(path.join(live, 'build'), 'utf8') === 'new' });
  assert.deepEqual(calls, ['stop','start']);
  assert.equal(fs.readFileSync(path.join(previous, 'build'), 'utf8'), 'old');
});

test('B1 精简控制面 FILES 含摘要所用的全部共享文件', () => {
  const source = fs.readFileSync(path.join(__dirname, '../../tools/deploy.js'), 'utf8');
  const files = new Set([...source.match(/const FILES = \[([^\]]+)\]/)[1].matchAll(/'([^']+)'/g)].map(m => m[1]));
  const bytes = require('../node-code.js').archive().bytes;
  const entries = Object.keys(JSON.parse(require('zlib').gunzipSync(bytes)));
  for (const name of entries.filter(f => f.startsWith('remote/'))) assert.ok(files.has(name.slice(7)), name);
});

test('B2 有跑单保护时资源上限给出固定原因，回执不带上游输出', async t => {
  const a = fixture(t);
  const result = await runJob({ ...a, spec: { ...a.spec, verify: '', budget: { hardMs: 180000, warnMs: 120000 } },
    execute: async () => { throw Object.assign(Error('执行者达到 CPU 时间上限'), { nodeLimit: true }); } });
  assert.equal(result.status, 'failed');
  assert.equal(result.error, '执行者达到 CPU 时间上限');
});

test('A5 执行者普通启动保持原优先级，Windows 显式开启才请求降优先级', async t => {
  const a = fixture(t);
  for (const [windows, lowerPriority, expected] of [[true, undefined, false], [true, true, true], [false, true, false]]) {
    await execute({ ...a, spec: { ...a.spec, mode: 'write' }, config: { ...a.config, lowerPriority },
      host: { windows }, cwd: a.root, state: {}, emit() {}, proxySource: {}, prompt: '运行',
      launch: async (_bin, _argv, opts) => {
        assert.equal(opts.lowerPriority, expected);
        return { code: 0, stdout: Buffer.alloc(0) };
      } });
  }
});

test('A1 常见的短代理用户名不会匹配每个含同一字母的普通输出', () => {
  const address = 'http://' + 'a' + ':' + 'proxy-value' + '@' + 'example.invalid';
  const guard = settings.proxyGuard({ HTTPS_PROXY: address });
  assert.equal(guard('ordinary task was completed'), false);
  assert.equal(guard('diff --git a/task b/task'), false);
  assert.equal(guard('login name = a'), true);
  assert.equal(guard(address), true);
});

test('A1 低权限隔离体检的磁盘缓存和设置接口只使用执行程序路径', async t => {
  const a = fixture(t);
  const proxy = 'http://fixture:' + 'health-fixture' + '@' + 'example.invalid';
  a.config.executors.codex.proxy = proxy;
  const { examine, maintenance } = require('../../local/win-box/maintenance.js');
  t.mock.method(require('../../local/win-box/account.js'), 'inspect', async () => ({ items: [] }));
  await examine(a.dir, a.config, {});
  const { health } = maintenance(a.dir, () => a.config).status(a.config, null, null);
  assert.ok(health);
  assert.equal(JSON.stringify(health).includes(proxy), false);
  assert.equal(fs.readFileSync(path.join(a.dir, 'runner-health.json'), 'utf8').includes(proxy), false);
});

test('B1 新版启动失败且已经停止，仍须换回旧目录并启动旧服务', async t => {
  const a = fixture(t), { activate } = require('../platform/worker-update.js');
  const live = path.join(a.temp, 'live'), staged = path.join(a.temp, 'staged'), previous = path.join(a.temp, 'previous');
  write(live, 'build', 'old'); write(staged, 'build', 'new');
  const calls = [];
  await assert.rejects(activate({ live, staged, previous, idle: () => true, healthy: () => false,
    service(action) {
      const build = fs.readFileSync(path.join(live, 'build'), 'utf8');
      calls.push([action, build]);
      if (build === 'new') throw Error('服务已失败');
    }
  }), /回退/);
  assert.deepEqual(calls.at(-1), ['restart', 'old']);
  assert.equal(fs.readFileSync(path.join(live, 'build'), 'utf8'), 'old');
});

test('B3 空闲清扫按时间裁剪节点日志，并回收遗留单的执行者缓存', async t => {
  const a = fixture(t), { sweepIdle } = require('../../local/node-work.js');
  const now = 90 * 864e5, logs = [{ at: now - 31 * 864e5, text: '过期' }, { at: now, text: '保留' }];
  write(a.dir, 'work/abandoned-1.runner-job/home/.cache/cli/data', 'cache');
  write(a.dir, 'board-sessions/keep', '会话');
  await sweepIdle(a.dir, now);
  const fresh = require('../../local/node-agent.js').recentLogs(logs, now);
  assert.deepEqual(fresh, logs.slice(1));
  assert.equal(fs.existsSync(path.join(a.dir, 'work/abandoned-1.runner-job')), false);
  assert.ok(fs.existsSync(path.join(a.dir, 'board-sessions/keep')));
});

test('A7 写替代文件前被占用，重试前还原被移走的原文件字节', async t => {
  const a = fixture(t), { applyJob, remember } = require('../../local/node-apply.js');
  const spec = { ...a.spec, verify: '' }, name = '原名.txt';
  const result = await runJob({ ...a, spec, proxySource: {}, execute: async ({ cwd }) => write(cwd, name, '更新\r\n') });
  remember(a.dir, spec, a.project, result);
  const req = { ...spec, ...result, commitMsg: '更新原件' };
  const original = fs.readFileSync(path.join(a.root, name));
  let attempts = 0;
  const failed = await applyJob(a.dir, req, a.config, undefined, { wait: async () => {}, apply: async root => {
    assert.deepEqual(fs.readFileSync(path.join(root, name)), original);
    attempts++;
    fs.unlinkSync(path.join(root, name));
    throw Object.assign(Error('busy'), { code: 'EPERM', path: path.join(root, name) });
  } });
  assert.match(failed.error, /原名.txt.*重试/);
  assert.equal(attempts, 3);
  assert.deepEqual(fs.readFileSync(path.join(a.root, name)), original);
  assert.ok((await applyJob(a.dir, req, a.config)).ok);
});

test('A2 长时间手动睡眠后认回原运行；普通断线和撤销登记仍遵守旧租约', async t => {
  const a = await controlNode(t, { now: () => 5000000 });
  await a.post('hello', { ...oldHello, platform: 'win32', requiresApproval: true });
  const row = { id: 'resume', node: 'worker', project: 'demo', status: 'queued', executor: 'codex',
    startHash: 'approved', nodeAttempt: 2, nodeLosses: 1,
    lost: { node: 'worker', at: 2000000, attempt: 1, startHash: 'approved', status: 'running' } };
  a.rows.push(row);
  const poll = suspendedMs => a.post('poll', { v: 1, running: [{ id: row.id, attempt: 1, suspendedMs }] });
  await assert.rejects(poll(0), { status: 409 });
  row.lost.revoked = true;
  await assert.rejects(poll(3600000), { status: 409 });
  delete row.lost.revoked;
  await poll(3600000);
  assert.equal(row.status, 'running');
  assert.equal(row.nodeAttempt, 1);
});

test('A2 上次成功心跳后的挂起时长只用一次，发送失败可重试', () => {
  const { sleepSample } = require('../../local/node-agent.js');
  let wall = 100, awake = 100;
  const sample = sleepSample(() => wall, () => awake);
  wall += 600; awake += 500;
  assert.equal(sample().suspendedMs, 0);
  wall += 3600000;
  const sent = sample();
  assert.equal(sent.suspendedMs, 3600100);
  assert.equal(sample().suspendedMs, sent.suspendedMs);
  wall += 600000;
  sent.ack();
  assert.equal(sample().suspendedMs, 600000);
});

test('B6 定时任务与模板保存标签，每次实际派单按当时负载选择节点', async t => {
  const a = fixture(t), flow = require('../flow.js')({ HOME: a.temp, CONF_DIR: a.dir }, { offlineExecutors: true, noTimers: true });
  t.after(() => flow._t.saveNow());
  const api = async (url, body) => {
    const [status, data] = await flow.handle(url, 'POST', new URLSearchParams(), async () => body, 'console');
    assert.equal(status, 200, data.error); return data;
  };
  for (const node of ['one', 'two']) {
    await flow.nodes.register({ name: node, action: 'add' });
    await flow.nodes.handle(node, '/node/hello', { ...oldHello, node, sandboxed: 'bwrap', tags: ['build'] });
  }
  const input = { action: 'save', executor: 'codex', mode: 'read', prompt: '检查项目', project: 'demo', nodeTag: 'build' };
  const template = await api('/flow/templates', { ...input, name: '检查' });
  const schedule = await api('/flow/schedules', { ...input, at: '02:00' });
  assert.equal(template.job.nodeTag, 'build');
  assert.equal(schedule.job.nodeTag, 'build');
  const first = await api('/flow/templates', { action: 'run', id: template.id });
  const next = await api('/flow/schedules', { action: 'run', id: schedule.id });
  assert.equal(first.node, 'one');
  assert.equal(next.node, 'two');
});

test('B2 执行和验收从实际启动入口套限额，超限时仍关闭当单代理', async () => {
  const { run } = require('../../local/node-executor.js');
  const limits = require('../platform/linux.js');
  for (const verify of [false, true]) {
    const calls = [];
    const opts = { cwd: '/fixture', box: { kind: 'bwrap', verify, resourceLimits: { processes: 321 } } };
    await assert.rejects(run('fixture-program', [], opts, {
      limits,
      boxCommand: async (_box, _bin, _args, request) => {
        assert.equal(request.verify, verify);
        return ['bwrap', ['--', 'fixture-program'], async () => calls.push('close')];
      },
      launch: async (bin, args) => {
        assert.equal(path.basename(bin), 'prlimit');
        assert.ok(args.includes('--nproc=321'));
        assert.deepEqual(args.slice(-3), ['bwrap', '--', 'fixture-program']);
        calls.push('launch');
        return { code: 152, stderr: Buffer.from('fixture output') };
      }
    }), { message: '执行者达到 CPU 时间上限', nodeLimit: true });
    assert.deepEqual(calls, ['launch', 'close']);
  }
});

test('A10 低权限账户只有一个执行者不能启动时，其余执行者仍在隔离内可用', async t => {
  const a = fixture(t), { agent } = require('../../local/node-agent.js');
  settings.save(a.dir, { ...a.config, isolation: 'account' });
  write(a.dir, 'runner-change.json', JSON.stringify({ phase: 'ready' }));
  const health = { items: [{ label: '读取节点状态被拒', ok: true },
    { label: 'claude --version', executor: 'claude', ok: false }] };
  let hello;
  const node = agent({ dir: a.dir, hostPlatform: 'win32', owner: a.temp,
    inspect: () => Object.fromEntries(settings.ids.map(id => [id, { installed: true, loggedIn: true }])),
    inspectIsolation: () => health, disk: async () => undefined,
    selfCheck: (checks, isolation) => require('../../local/node-agent.js').startupChecks(checks, isolation, { runtime: '22.12', git: () => true }),
    post: async (route, body) => {
      if (route === 'hello') { hello = body; return { leaseMs: 90000 }; }
      return { jobs: [], apply: [], cancel: [] };
    } });
  try { await node.step(); } finally { node.stop(); }
  assert.equal(hello.sandboxed, 'account');
  assert.deepEqual(hello.issues, ['claude']);
  assert.ok(hello.executors.some(e => e.id === 'codex'));
  assert.ok(!hello.executors.some(e => e.id === 'claude'));
  assert.ok(require('../node-proto.js').dispatchError({ why: '外部内容' }, hello));
  health.items[0].ok = false;
  assert.equal(require('../../local/win-box/account.js').passed({ isolation: 'account' }, health, 'win32'), false);
});

test('A9 编译器在标准输出报告隔离拦截时只交固定修复提示', async t => {
  const a = fixture(t), { compile } = require('../../local/win-box/account.js');
  const csc = path.join(a.temp, '假编译器.exe');
  write(a.temp, path.basename(csc), 'fixture');
  const launch = async () => ({ code: 1, stdout: Buffer.from('fixture output 0x800700E1'), stderr: Buffer.alloc(0) });
  await assert.rejects(compile(a.dir, { csc, launch }), e => e.message.includes('保护历史记录') && !e.message.includes('fixture'));
});

test('A3 批量忽略纯换行时，提示隐藏私密文件名并保留二进制和模式改动', async t => {
  const a = fixture(t), name = 'fixture' + '@' + 'example.invalid', logs = [];
  write(a.root, name, 'a\nb\n');
  write(a.root, 'binary.dat', Buffer.from([0, 10, 1]));
  write(a.root, 'mode.txt', 'a\n');
  a.git('add', '--', name, 'binary.dat', 'mode.txt'); a.git('commit', '-qm', '基线文件');
  const result = await runJob({ ...a, spec: { ...a.spec, verify: '' }, proxySource: {},
    emit: event => logs.push(event), execute: async ({ cwd }) => {
      write(cwd, name, 'a\r\nb\r\n');
      write(cwd, 'binary.dat', Buffer.from([0, 13, 10, 1]));
      if (process.platform !== 'win32') { write(cwd, 'mode.txt', 'a\r\n'); fs.chmodSync(path.join(cwd, 'mode.txt'), 0o755); }
    } });
  assert.equal(result.status, 'ok', result.error);
  assert.ok(!JSON.stringify(logs).includes(name));
  assert.ok(logs.some(e => /纯换行/.test(e.text)));
  assert.deepEqual(result.files.map(f => f.path), process.platform === 'win32' ? ['binary.dat'] : ['binary.dat', 'mode.txt']);
});

test('B1 窗口可更新以点号登记的执行机，预留失败不发归档', async t => {
  const a = fixture(t), requests = [];
  const control = require('../../local/node-console.js').controller(a.dir, null, async (route, message) => {
    requests.push([route, message.name]); throw Error('测试执行机繁忙');
  }, null, { transfer() { assert.fail('没有空闲预留'); } });
  await assert.rejects(control.action({ action: 'update-worker', name: 'build.01', host: 'fixture-host' }), /繁忙/);
  assert.deepEqual(requests, [['/flow/nodes', 'build.01']]);
});

test('A7 异常退出留下的临时合入原件由节点持锁清扫，其他目录保留', async t => {
  const a = fixture(t);
  write(a.dir, 'work/.apply-backup-abc123/file', '原件');
  write(a.dir, 'work/fixture/file', '保留');
  await require('../../local/node-work.js').sweep(a.dir, Date.now());
  assert.equal(fs.existsSync(path.join(a.dir, 'work/.apply-backup-abc123')), false);
  assert.equal(fs.readFileSync(path.join(a.dir, 'work/fixture/file'), 'utf8'), '保留');
});
