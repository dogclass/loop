'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const win = require('../platform/win32.js');
const linux = require('../platform/linux.js');
const { execute, probe } = require('../../local/node-executor.js');
const proto = require('../node-proto.js');
const createAi = require('../ai.js');

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-slot-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}
const fakeHost = () => ({ ...win, windows: true, privateDir() {}, importAgyDefault() {},
  accountExecutable: () => process.execPath, accountProcess: () => '' });
const secret = () => crypto.randomBytes(24).toString('hex');
const auth = () => ({ token: { access_token: secret(), refresh_token: secret() }, id_token_email: secret() + '@example.invalid' });
const put = (home, slot, data) => fs.writeFileSync(win.agyFile(home, slot, true), JSON.stringify(data));
const query = slot => new URLSearchParams({ tool: 'agy', slot });
const post = (api, p, b) => api.handle('/ai/' + p, 'POST', null, () => ({ tool: 'agy', ...b }));

test('官方交互窗口、派单和节点体检均使用所选平台的反重力环境', async t => {
  const home = temp(t);
  for (const windows of [true, false]) {
    const host = windows ? fakeHost() : linux;
    for (const slot of ['default', 'two']) {
      const dir = proto.accountHome(home, 'agy', slot);
      const check = env => {
        assert.equal(env.HOME, dir);
        if (windows) assert.equal(env.USERPROFILE, dir);
        assert.equal(env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, windows ? '1' : undefined);
      };
      let launched = 0;
      await host.loginConsole('agy', dir, process.execPath, (_bin, _args, opts) => {
        check(opts.env); launched++;
        const child = new EventEmitter(); process.nextTick(() => child.emit('exit', 0)); return child;
      });
      await execute({ spec: { executor: 'agy', accountSlot: slot, mode: 'read', timeouts: { runMs: 1000 } },
        config: { executors: { agy: { bin: process.execPath } } }, state: {}, emit() {}, owner: home, host, dir: home,
        launch: async (_bin, args, opts) => {
          assert.ok(args.includes('-p')); check(opts.env); launched++;
          return { code: 0, stdout: Buffer.from('完成') };
        } });
      assert.equal(launched, 2);
    }
    const seen = [];
    const launch = async (_bin, args, { env }) => {
      if (windows) { assert.equal(env.HOME, home); assert.equal(env.USERPROFILE, home); }
      assert.equal(env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, windows ? '1' : undefined);
      seen.push(args[0]); return { code: 0, stdout: Buffer.from('模型\t说明') };
    };
    const r = await probe('agy', process.execPath, home, home, true, host, launch);
    assert.ok(r.installed);
    assert.equal(r.loggedIn, !windows);
    assert.deepEqual(seen, windows ? ['--version'] : ['--version', 'models']);
  }
  put(home, 'two', auth());
  const version = async () => ({ code: 0, stdout: Buffer.from('1') });
  assert.ok((await probe('agy', process.execPath, home, home, true, fakeHost(), version)).loggedIn);
  fs.writeFileSync(win.agyMarker(proto.accountHome(home, 'agy', 'two')), '1');
  assert.equal((await probe('agy', process.execPath, home, home, true, fakeHost(), version)).loggedIn, false);
});

test('假主目录按文件类型共享，只在跨卷时复制', () => {
  const owner = path.resolve('owner'), slot = path.join(owner, '.agy-homes', 'two');
  const mcp = path.join('.gemini', 'config', 'mcp_config.json');
  for (const failure of ['', 'EXDEV', 'EACCES']) {
    const calls = [], io = {
      statSync(file) { return { isDirectory: () => path.basename(file) === '.ssh', isFile: () => true }; },
      mkdirSync() {},
      symlinkSync(src, dest, type) { calls.push([type, src, dest]); },
      linkSync(src, dest) {
        calls.push(['硬链接', src, dest]);
        if (failure) throw Object.assign(Error(), { code: failure });
      },
      copyFileSync(src, dest, flags) { assert.equal(flags, fs.constants.COPYFILE_EXCL); calls.push(['复制', src, dest]); },
    };
    win.linkAgyHome(owner, slot, io);
    const row = (op, name) => [op, path.join(owner, name), path.join(slot, name)];
    const want = [row('junction', '.ssh')];
    for (const file of ['.gitconfig', mcp]) {
      want.push(row('硬链接', file));
      if (failure === 'EXDEV') want.push(row('复制', file));
    }
    assert.deepEqual(calls, want);
    calls.length = 0; io.statSync = () => { throw Error(); };
    win.linkAgyHome(owner, slot, io); assert.deepEqual(calls, []);
  }
});

test('默认槽位私有导入只尝试一次，已有文件、并发登录、空凭据和异常均保留原状', t => {
  for (const mode of ['已有', 'utf8', 'utf16le', '空', '失败', '并发']) {
    const home = temp(t), raw = JSON.stringify(auth()), existing = JSON.stringify(auth());
    const file = win.agyFile(home, 'default', true);
    if (mode === '已有') fs.writeFileSync(file, existing);
    let reads = 0;
    const read = () => {
      reads++;
      if (mode === '并发') fs.writeFileSync(file, existing);
      if (mode === '失败') throw Error(secret());
      if (mode === '空') return null;
      return Buffer.from(mode === 'utf16le' ? '\ufeff' + raw + '\0' : raw, mode === 'utf16le' ? mode : 'utf8');
    };
    const write = (path, data, options) => { assert.equal(options.exclusive, true); linux.privateWrite(path, data, options); };
    for (let i = 0; i < 2; i++) win.importAgyDefault(home, home, read, write);
    assert.equal(reads, mode === '已有' ? 0 : 1);
    if (mode === '空' || mode === '失败') assert.ok(!fs.existsSync(file));
    else assert.ok(fs.readFileSync(file, 'utf8') === (['已有','并发'].includes(mode) ? existing : raw));
  }
});

test('新电脑先开回环再登默认号：登完强制再导入一次，不受启动时的凭单和旧标记影响', t => {
  const home = temp(t), raw = JSON.stringify(auth()), file = win.agyFile(home, 'default', true);
  let blob = null, reads = 0;
  const read = () => { reads++; return blob; };
  // 默认写法是 Windows 私密文件（PowerShell），Linux 全量上会抛错提前返回：换成普通写文件
  const write = (p, d, o = {}) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, d, { flag: o.exclusive ? 'wx' : 'w' }); };
  win.importAgyDefault(home, home, read, write); // 启动时还没登录：读空，占掉凭单
  fs.writeFileSync(win.agyMarker(home), '1'); // 上一版登录后写下的「不支持」标记
  blob = Buffer.from(raw);
  win.importAgyDefault(home, home, read, write);
  assert.equal(reads, 1); assert.ok(!fs.existsSync(file)); // 平时仍只读一次
  win.importAgyDefault(home, home, read, write, { again: true });
  assert.equal(reads, 2); assert.equal(fs.readFileSync(file, 'utf8'), raw);
});

test('新版反重力登录写 -unified 文件：登录状态和账号目录都认，两个都有时取较新的', t => {
  const home = temp(t), base = path.dirname(win.agyFile(home, 'default', true));
  const uni = path.join(base, 'antigravity-oauth-token-unified'), old = path.join(base, 'antigravity-oauth-token');
  assert.ok(!win.agyLoggedIn(home, 'default'));
  fs.writeFileSync(uni, JSON.stringify({ ...auth(), unified: true }));
  assert.equal(win.agyFile(home, 'default'), uni); assert.ok(win.agyLoggedIn(home, 'default'));
  fs.writeFileSync(old, JSON.stringify(auth())); fs.utimesSync(old, new Date(Date.now() - 60e3), new Date(Date.now() - 60e3));
  assert.equal(win.agyFile(home, 'default'), uni); // 老文件是旧的
  fs.utimesSync(old, new Date(), new Date(Date.now() + 60e3));
  assert.equal(win.agyFile(home, 'default'), old);
  assert.equal(win.agyFile(home, 'default', true), old); // 写入仍用老名字
  // 启动导入：已有 -unified 就不再从系统凭据导
  const h2 = temp(t); fs.mkdirSync(path.dirname(win.agyFile(h2, 'default', true)), { recursive: true });
  fs.writeFileSync(path.join(path.dirname(win.agyFile(h2, 'default', true)), 'antigravity-oauth-token-unified'), '{}');
  let reads = 0; win.importAgyDefault(h2, h2, () => { reads++; return null; });
  assert.equal(reads, 0);
});

test('默认号登录后读不到凭据：说人话、不写停用标记；导入到了就算登录成功', async t => {
  const home = temp(t), logs = [], data = auth();
  let imported = false, againCalls = 0;
  const host = { ...fakeHost(), importAgyDefault(owner, conf, read, write, opt) {
    if (opt?.again) { againCalls++; if (imported) put(home, 'default', data); } } };
  const api = createAi({ HOME: home, CONF_DIR: home, NAME_RE: /^[\w-]+$/, loop: true, platform: host,
    agyUsageCmd: async () => ({ out: '{}' }), log: s => logs.push(s), beat() {}, loginConsole: async () => {} });
  const login = async () => {
    await post(api, 'login', { slot: 'default' });
    for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));
    return (await api.handle('/ai/login', 'GET', query('default')))[1];
  };
  fs.writeFileSync(win.agyMarker(home), '1');
  const first = await login();
  assert.match(first.error, /没读到反重力的登录/); assert.doesNotMatch(first.error, /只能用 default/);
  assert.ok(!fs.existsSync(win.agyMarker(home)));
  imported = true;
  assert.ok((await login()).ok);
  assert.equal(againCalls, 2);
  assert.ok(!JSON.stringify(logs).includes(data.token.access_token));
});

test('登录退出但没有文件会持久停用，重登后恢复额度与挑号，可切换和移除', async t => {
  const home = temp(t), logs = [], beats = [], slots = [], data = auth(), host = fakeHost();
  let success = false;
  let usageCalls = 0;
  const usageOut = JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [{ name: 'Gemini Models', buckets: [
    { window: 'weekly', remaining_fraction: 0.9, reset_time: new Date(Date.now() + 86400000).toISOString() },
    { window: '5h', remaining_fraction: 0.7, reset_time: new Date(Date.now() + 60000).toISOString() }] }] } } });
  const make = () => createAi({ HOME: home, CONF_DIR: home, NAME_RE: /^[\w-]+$/, loop: true, platform: host,
    agyUsageCmd: async () => { usageCalls++; return { out: usageOut }; },
    log: s => logs.push(s), beat: (...args) => beats.push(args), loginConsole: async (_tool, dir) => {
      slots.push(dir);
      if (success) put(home, 'two', data);
    } });
  let api = make();
  const result = [];
  result.push(await post(api, 'accounts', { name: 'two' }));
  const login = async () => {
    result.push(await post(api, 'login', { slot: 'two' }));
    await new Promise(resolve => setImmediate(resolve));
    const [,status] = await api.handle('/ai/login', 'GET', query('two')); result.push(status);
    return status;
  };
  assert.equal((await login()).error, win.agyUnsupported);
  assert.deepEqual(logs, ['反重力槽位 two：' + win.agyUnsupported]);
  assert.deepEqual(beats, [['agy-login', false, logs[0]]]);
  api = make();
  put(home, 'two', data); // 外部出现文件仍不能抹掉失败记录。
  const info = (await api.list('agy')).accounts.find(a => a.slot === 'two');
  assert.equal(info.issue, win.agyUnsupported); assert.ok(!info.loggedIn);
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async url => {
    requests++;
    return { status: 200, ok: true, json: async () => (url.endsWith('loadCodeAssist') ? { currentTier: { name: 'Pro' } } : {}) };
  });
  const pick = require('../flow-acct-cost.js')({ file: path.join(home, 'cost'), getAi: () => api, beat() {} });
  assert.ok(!(await pick.select({ executor: 'agy' })).slot);
  assert.equal((await api.quota('agy', 'two', true)).error, 'unsupported');
  assert.equal(requests, 0); assert.equal(usageCalls, 0);
  success = true;
  assert.ok((await login()).ok);
  assert.deepEqual(slots, Array(2).fill(path.join(home, '.agy-homes', 'two')));
  // 开始和结束一轮都要核对额度，不必等只用于显示订阅名的网络请求。
  const job = { executor: 'agy' };
  assert.equal((await pick.select(job, { claim: true })).slot, 'two');
  assert.equal(usageCalls, 1); assert.equal(requests, 0);
  assert.ok(pick.inUse('agy', 'two'));
  const later = Date.now() + 16000; // 跨过 15 秒强制刷新缓存，确保结算也真的查了第二次额度。
  const time = t.mock.method(Date, 'now', () => later);
  await pick.finish(job);
  assert.equal(pick.inUse('agy', 'two'), '');
  assert.equal(usageCalls, 2); assert.equal(requests, 0);
  const q = await api.quota('agy', 'two', true); result.push(q, await api.list('agy'));
  time.mock.restore();
  assert.equal(q.cached, true, '账号页共享挑号的额度缓存，仍能补齐订阅名');
  assert.equal(q.data.five_hour.percent, 30); assert.equal(usageCalls, 2); assert.equal(requests, 1); assert.equal(q.data.plan, 'Pro');
  assert.equal((await pick.select({ executor: 'agy' })).slot, 'two');
  await post(api, 'current', { slot: 'two' }); assert.equal(api.current('agy'), 'two');
  await post(api, 'current', { slot: 'default' });
  assert.ok((await api.removeAccount({ id: 'agy:two' })).ok);
  for (const value of [data.token.access_token, data.token.refresh_token, data.id_token_email])
    assert.ok(!JSON.stringify([...logs, ...result]).includes(value));
});

if (process.platform === 'win32') test('PowerShell 只在随机测试 Target 上往返，完成后清理', () => {
  const target = 'vpsc-test:agy-' + crypto.randomUUID(), bytes = crypto.randomBytes(48);
  const exe = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = path.join(__dirname, 'fixtures', 'agy-credential.ps1');
  const fixture = action => require('node:child_process').spawnSync(exe,
    ['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',script,action,target],
    { windowsHide: true, input: action === 'write' ? bytes.toString('base64') : '', stdio: ['pipe','ignore','ignore'] }).status;
  assert.equal(fixture('write'), 0);
  try { assert.ok(win.readAgyCredential(target).equals(bytes)); }
  finally { assert.equal(fixture('remove'), 0); }
});

test('控制面把反重力槽位写入 Windows 回环节点的开跑签名，Linux 沿用原派单', async t => {
  for (const platform of ['win32','linux']) {
    const home = temp(t);
    const ai = { list: async () => ({ accounts: ['one','two'].map(slot => ({ slot, loggedIn: true })) }),
      quota: async (_tool, slot) => ({ data: { five_hour: { percent: slot === 'one' ? 100 : 10 } } }) };
    const flow = require('../flow.js')({ HOME: home, CONF_DIR: home, localControl: true, edition: 'loop', getAi: () => ai }, { noTimers: true });
    await flow.nodes.register({ action: 'add', name: 'local-pc' });
    await flow.nodes.handle('local-pc', '/node/hello', { v: 1, node: 'local-pc', version: '1', platform, accountSlots: true,
      concurrency: 2, requiresApproval: true, projects: [{ id: 'demo', path: home, label: '项目' }], executors: [{ id: 'agy' }] });
    const job = await flow._t.create({ executor: 'agy', project: 'demo', prompt: '读说明' });
    const [, { start }] = await flow.handle('/flow/job', 'GET', new URLSearchParams({ id: job.id }), () => ({}), 'console');
    assert.ok(start);
    assert.equal(start.accountSlot, platform === 'win32' ? 'two' : undefined);
    if (platform === 'win32') assert.notEqual(proto.specHash(start), proto.specHash({ ...start, accountSlot: 'one' }));
    flow._t.saveNow();
  }
});

test('两个槽位可在工作副本并发运行，回复和补丁拦住刷新前后的私密字段', async t => {
  const a = require('./helpers/home-node.js').fixture(t), host = fakeHost(), owner = temp(t);
  const { runJob } = require('../../local/node-work.js');
  const previous = process.env.VPSC_EDITION;
  process.env.VPSC_EDITION = 'loop';
  t.after(() => { if (previous === undefined) delete process.env.VPSC_EDITION; else process.env.VPSC_EDITION = previous; });
  const bin = a.config.executors.agy.bin;
  fs.writeFileSync(bin, `
    const fs = require('fs'), path = require('path'), crypto = require('crypto');
    if (process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE !== '1' || process.env.HOME !== process.env.USERPROFILE) process.exit(9);
    const file = path.join(process.env.HOME, '.gemini/antigravity-cli/antigravity-oauth-token');
    const data = JSON.parse(fs.readFileSync(file));
    const prompt = process.argv.at(-1);
    if (prompt === '检查回复') fs.writeSync(1, data.id_token_email);
    else if (prompt === '检查补丁') {
      data.token.access_token = crypto.randomUUID();
      fs.writeFileSync(file, JSON.stringify(data));
      fs.writeFileSync('新文件', data.token.access_token);
      fs.writeSync(1, '完成');
    } else fs.writeSync(1, path.basename(process.env.HOME));
  `);
  const events = [], config = a.config;
  for (const slot of ['one','two']) put(owner, slot, auth());
  const run = (slot, prompt, mode, id) => runJob({ dir: a.dir, config, project: a.project, host, owner, emit: e => events.push(e),
    spec: { ...a.spec, executor: 'agy', accountSlot: slot, mode, retries: 0, verify: '', prompt, id } });
  const jobs = await Promise.all(['one','two'].map(slot => run(slot, '核对槽位', 'read', slot)));
  for (const [i, slot] of ['one','two'].entries()) {
    assert.equal(jobs[i].status, 'ok'); assert.equal(jobs[i].answer, slot);
  }
  for (const [i, prompt] of ['检查回复','检查补丁'].entries()) {
    events.length = 0;
    const result = await run('one', prompt, 'write', 'leak' + i);
    assert.equal(result.status, 'failed'); assert.ok(!result.answer && !result.patch);
    assert.ok(!events.some(e => e.kind === 'answer'));
  }
});

test('账号页按后端槽位能力显示说明，登录和打开共用本机窗口，额度走接口', async () => {
  const vm = require('node:vm'), asks = [], opened = [], quotas = [];
  const ctx = vm.createContext({ ACTS: {}, store: { get() {} }, document: { addEventListener() {} },
    ask: async (_title, opts) => { asks.push(opts.text); }, esc: s => s });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../../local/public/ai.js'), 'utf8'), ctx);
  ctx.opened = opened; ctx.quotas = quotas;
  vm.runInContext("AI.lists.agy = { fileProfiles: true }; localLogin = slot => opened.push(slot); loadAiQuota = (...args) => quotas.push(args)", ctx);
  await ctx.aiAdd('agy');
  assert.ok(asks[0].includes('本机主目录\\.agy-homes\\名字') && asks[0].includes('各自续期'));
  await ctx.ACTS['ai-login']({ dataset: { tool: 'agy', slot: 'two' } });
  await ctx.ACTS['ai-open']({ dataset: { tool: 'agy', slot: 'three' } });
  await ctx.aiAgyUsage('two');
  assert.deepEqual(opened, ['two','three']);
  assert.deepEqual(Array.from(quotas[0]), ['agy','two',true]);
  assert.ok(ctx.aiQuotaHtml('agy', { issue: win.agyUnsupported }).includes(win.agyUnsupported));
});
