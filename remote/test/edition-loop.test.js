'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const cp = require('node:child_process');
const root = path.resolve(__dirname, '../..');
test.beforeEach(t => require('./fixtures/loop-io.js')(require('../platform/index.js'), (obj, key, fn) => t.mock.method(obj, key, fn)));
// fs.cpSync 在 Windows 上遇到中文路径会让进程直接崩掉（node-cpsync-chinese），测试里用手写拷贝
function copyDir(src, dst, skip = () => false) {
  if (!fs.statSync(src).isDirectory()) { fs.mkdirSync(path.dirname(dst), { recursive: true }); fs.copyFileSync(src, dst); return; }
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    if (skip(e.name)) continue;
    const s = path.join(src, e.name), d = path.join(dst, e.name);
    if (e.isDirectory()) copyDir(s, d, skip); else if (e.isFile()) fs.copyFileSync(s, d);
  }
}
function temp(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(process.platform === 'win32' ? os.homedir() : os.tmpdir(), 'vpsc-loop-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('三个版本的默认位置和端口独立，回环支持参数和环境变量', t => {
  const app = temp(t);
  for (const [arg, edition, folder, ui, agent] of [
    ['', 'personal', '', 3900, 17690], ['--product', 'product', 'VPSConsole', 3910, 27690],
    ['--loop', 'loop', 'VPSCLoop', 3920, 37690], ['', 'loop', 'VPSCLoop', 3920, 37690],
  ]) {
    const src = "const e=require('./local/edition'); require('fs').writeSync(1,JSON.stringify([e.EDITION,e.DATA_DIR,e.DEFAULTS.uiPort||3900,e.DEFAULTS.local?.agent||17690,e.DEFAULTS.control||'ssh']))";
    const out = cp.execFileSync(process.execPath, ['-e', src, '--', 'server.js', arg], { cwd: root, encoding: 'utf8', stdio: ['ignore','pipe','pipe'],
      env: { ...process.env, APPDATA: app, VPSC_DATA: '', VPSC_EDITION: arg ? '' : edition } });
    assert.deepEqual(JSON.parse(out), [edition, folder ? path.join(app, folder) : root, ui, agent, edition === 'loop' ? 'local' : 'ssh']);
  }
});

test('构建只暂存应用，开关表的独占文件与包内容一致', t => {
  const tmp = temp(t);
  for (const name of ['remote', 'local', 'tools', 'VERSION', 'product'])
    copyDir(path.join(root, name), path.join(tmp, name), n => n === 'target');
  const r = cp.spawnSync(process.execPath, ['tools/build-product.js', '--edition', 'loop', '--stage-only'],
    { cwd: tmp, stdio: ['ignore','pipe','pipe'], env: { ...process.env, VPSC_SIGN_KEY: path.join(tmp, '没有签名私钥') }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const stage = path.join(tmp, 'dist/loop-stage');
  assert.deepEqual(fs.readdirSync(stage), ['app']);
  const { table, enabled } = require('../features.js');
  for (const [name, f] of Object.entries(table)) {
    for (const file of f.files) assert.equal(fs.existsSync(path.join(stage, 'app', file)), !!enabled('loop')[name], file);
    for (const edition of ['personal', 'product']) assert.equal(!!enabled(edition)[name], f[edition], name);
  }
  for (const file of ['local/ops.js','remote/term.sh','remote/web/viewer.html','remote/ops.js'])
    assert.equal(fs.existsSync(path.join(stage, 'app', file)), false, file);
  const home = path.join(tmp, '用户');
  fs.mkdirSync(home);
  const smoke = cp.spawnSync(process.execPath, ['--require', path.join(__dirname, 'fixtures/loop-stage.cjs'),
    path.join(stage, 'app/local/server.js'), '--loop', '--no-open'], { cwd: home, encoding: 'utf8', timeout: 240000,
    stdio: ['ignore','pipe','pipe'], env: { ...process.env, HOME: home, USERPROFILE: home, VPSC_DATA: path.join(tmp, '数据'),
      VPSC_CONF_DIR: '', VPSC_EDITION: '' } });
  assert.equal(smoke.status, 0, smoke.stderr + (smoke.error || ''));
  assert.match(smoke.stdout, /暂存包验收通过/);
});

test('Windows 控制面令牌读取按文件身份缓存，通过注入核对 ACL 次数', t => {
  const file = path.join(temp(t), 'token');
  let checks = 0;
  const read = require('../platform/win32.js').cachedPrivateRead((action, p) => {
    assert.equal(action, 'read'); checks++; return fs.readFileSync(p).toString('base64');
  });
  fs.writeFileSync(file, '一');
  assert.equal(read(file), '一'); assert.equal(read(file), '一'); assert.equal(checks, 1);
  fs.writeFileSync(file, '两个字'); assert.equal(read(file), '两个字'); assert.equal(checks, 2);
});

test('外部单拒绝原因按版本给出，审批签名覆盖节点使用的账号', () => {
  const p = require('../node-proto.js');
  const err = p.dispatchError({ why: '来自 GitHub Issue' }, { name: '本机' }, 'loop');
  assert.match(err.message, /GitHub Issue/); assert.match(err.boardReason, /本机版只接/);
  assert.doesNotMatch(err.message + err.boardReason, /VPS/);
  const s = { timeouts: {}, accountSlot: 'one' };
  assert.notEqual(p.specHash(s), p.specHash({ ...s, accountSlot: 'two' }));
});

test('节点执行环境仅接受受支持的账号名，默认目录原位使用', t => {
  const dir = temp(t), env = require('../../local/node-executor.js').executorEnv;
  for (const [tool, key] of [['codex','CODEX_HOME'], ['claude','CLAUDE_CONFIG_DIR']]) {
    assert.equal(env(tool, dir, 'default', dir)[key], path.join(dir, '.' + tool));
    assert.equal(env(tool, dir, 'two', dir)[key], path.join(dir, '.' + tool + '-two'));
    assert.throws(() => env(tool, dir, '../bad', dir));
  }
});

test('本机官方登录只传账号目录，接口不回传登录材料', async t => {
  const home = temp(t), seen = [];
  const a = require('../ai.js')({ HOME: home, CONF_DIR: home, NAME_RE: /^[\w-]{1,40}$/, loop: true,
    slotPaths: s => ({ dir: path.join(home, s === 'default' ? '.claude' : '.claude-' + s) }),
    loginConsole: async (tool, dir) => seen.push([tool, dir]) });
  const call = (p,b) => a.handle('/ai/' + p, 'POST', new URLSearchParams(), () => b);
  await call('accounts', { tool: 'codex', name: 'two' });
  const dir = path.join(home, '.codex-two'), secret = 'fixture-secret-二';
  fs.writeFileSync(path.join(dir, 'auth.json'), JSON.stringify({ tokens: { access_token: secret } }));
  const r = await call('login', { tool: 'codex', slot: 'two' });
  assert.equal(r[0], 200); assert.deepEqual(seen, [['codex', dir]]);
  const list = await a.list('codex');
  assert.ok(list.accounts.some(s => s.slot === 'two' && s.loggedIn));
  assert.doesNotMatch(JSON.stringify([r, list]), /fixture-secret/);
});

test('节点派单按能力、版本和三个独立开关挑号，闲时优先快重置的号', async t => {
  const { enabled } = require('../features.js');
  const home = temp(t);
  for (const [edition, capable, off, expected] of [
    ['loop',true,'','two'], ['loop',false,'',''], ['personal',true,'',''], ['product',true,'',''],
    ...['accounts','quotaProbe','acctPick'].map(key => ['loop',true,key,'']),
  ]) {
    const conf = fs.mkdtempSync(path.join(home, 'flow-'));
    const features = enabled(edition); if (off) delete features[off];
    const calls = [];
    const ai = { list: async () => { calls.push('list'); return { accounts: ['one','two'].map(slot => ({ slot, loggedIn: true })) }; },
      quota: async (ex, slot) => { calls.push(slot); return { data: { five_hour: { percent: slot === 'one' ? 100 : 5, resetsAt: Date.now() + 100000 } } }; } };
    const f = require('../flow.js')({ HOME: home, CONF_DIR: conf, localControl: true, edition, features, getAi: () => ai }, { noTimers: true });
    await f.nodes.register({ action: 'add', name: 'local-pc' });
    await f.nodes.handle('local-pc', '/node/hello', { v: 1, node: 'local-pc', version: '1', platform: process.platform,
      accountSlots: capable, concurrency: 1, requiresApproval: true, projects: [{ id: 'demo', path: home, label: '测试' }], executors: [{ id: 'codex' }] });
    const j = await f._t.create({ executor: 'codex', project: 'demo', model: 'simple', prompt: '核对说明', idle: true });
    const [,detail] = await f.handle('/flow/job', 'GET', new URLSearchParams({ id: j.id }), () => ({}), 'console');
    assert.equal(detail.start?.accountSlot || '', expected);
    assert.equal(calls.length > 0, !!expected);
    if (edition === 'loop' && !capable) assert.match(j.log, /默认号/);
    f._t.saveNow();
  }
});

test('本机登录材料不写入副本，假执行者输出账号令牌时不产生回执或补丁', async t => {
  const a = require('./helpers/home-node.js').fixture(t), mark = 'loop-fixture-token-7ea1';
  const home = path.join(a.temp, '用户'), acct = path.join(home, '.codex-two');
  fs.mkdirSync(acct, { recursive: true });
  fs.writeFileSync(path.join(acct, 'auth.json'), JSON.stringify({ tokens: { access_token: mark } }));
  const bin = path.join(a.temp, 'fake.cjs');
  fs.writeFileSync(bin, `const fs=require('fs'), path=require('path');
    const token=JSON.parse(fs.readFileSync(path.join(process.env.CODEX_HOME,'auth.json'))).tokens.access_token;
    if (fs.existsSync('auth.json')) throw Error('凭据进了副本');
    fs.writeFileSync(path.join(process.env.CODEX_HOME, 'ran'), '已执行');
    fs.writeFileSync('output.txt', token);
    console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:token}}));`);
  t.mock.method(os, 'homedir', () => home);
  const events = [];
  const result = await require('../../local/node-work.js').runJob({ dir: a.dir, project: a.config.projects[0],
    config: { ...a.config, executors: { codex: { bin } } }, spec: { ...a.spec, executor: 'codex', accountSlot: 'two', mode: 'write', verify: '' },
    emit: e => events.push(e) });
  assert.equal(fs.readFileSync(path.join(acct, 'ran'), 'utf8'), '已执行');
  assert.equal(result.status, 'failed'); assert.match(result.error, /凭据|登录信息/);
  assert.ok(!result.patch); assert.ok(!JSON.stringify([events,result]).includes(mark));
});

test('回环外壳只登记给回环版，个人版和发行版的包和页面都不带', () => {
  const { enabled, excluded, routeFeature } = require('../features.js');
  const files = ['local/public/loop/loop.css', 'local/public/loop/loop-shell.js', 'local/public/loop/loop-ux.js', 'local/public/loop/loop-task.js', 'local/public/loop/loop-find.js', 'local/public/loop/loop-code.js', 'local/public/loop/loop-composer.js', 'local/public/loop/loop-pages.js', 'local/public/loop/loop-search.js', 'local/public/loop/loop-sched.js', 'local/public/loop/loop-tools.js'];
  for (const file of files) assert.ok(fs.existsSync(path.join(root, file)), file);
  for (const edition of ['personal', 'product']) for (const file of files) assert.ok(excluded(enabled(edition)).includes(file), edition + ' ' + file);
  assert.ok(!excluded(enabled('loop')).some(file => files.includes(file)));
  // 没有接口的功能不能把任意路径都认成自己的
  assert.equal(routeFeature('/flow/status'), undefined);
});

test('自用绕路和发行版向导分别登记，回环包都不提供', () => {
  const { enabled } = require('../features.js');
  assert.equal(enabled('personal').vpnRoute, true);
  assert.equal(enabled('product').setup, true);
  for (const [edition, key] of [['personal','setup'],['product','vpnRoute'],['loop','setup'],['loop','vpnRoute']])
    assert.equal(enabled(edition)[key], undefined);
});

test('本机官方 CLI 窗口参数不插值账号名，等待窗口退出', async t => {
  const { EventEmitter } = require('node:events'), cli = require('../platform/account-cli.js');
  const home = temp(t);
  for (const win of [false, true]) {
    for (const [tool, args, key] of [['codex',['login'],'CODEX_HOME'],['claude',['auth','login'],'CLAUDE_CONFIG_DIR'],['opencode',['auth','login'],'']]) {
      const exe = path.join(home, '官方 ' + tool + (win ? '.exe' : ''));
      const child = new EventEmitter();
      const running = cli.login(tool, home, exe, win, (file, argv, opts) => {
        assert.equal(opts.cwd, win ? os.tmpdir() : home); assert.equal(opts.stdio, 'ignore');
        if (key) assert.equal(opts.env[key], home);
        if (win) {
          assert.match(file, /powershell\.exe$/i); assert.ok(argv.at(-1).includes('Start-Process'));
          assert.ok(!argv.at(-1).includes(exe)); assert.equal(opts.env.VPSC_LOGIN_EXE, exe);
          assert.equal(opts.env.VPSC_LOGIN_ARGS, args.map(s => '"' + s + '"').join(' '));
        } else { assert.equal(file, 'x-terminal-emulator'); assert.deepEqual(argv, ['-e',exe,...args]); }
        return child;
      });
      child.emit('exit', 0); await running;
    }
  }
});

test('关闭任意账号挑选前提后 MCP 工具和主控说明不再建议额度或切号', () => {
  const { table } = require('../features.js'), file = require.resolve('../flow-mcp.js');
  for (const key of ['accounts','quotaProbe','acctPick']) {
    const previous = table[key].personal;
    try {
      table[key].personal = false; delete require.cache[file];
      const bridge = require('../flow-mcp.js');
      assert.ok(bridge.instructions);
      assert.doesNotMatch(JSON.stringify([bridge.instructions,bridge.TOOLS]), /额度|切号|换号/);
    } finally { table[key].personal = previous; delete require.cache[file]; }
  }
});

test('普通节点单撞限额时换号，旧签名失效，下一单避开冷却号', async t => {
  const home = temp(t), conf = path.join(home, '控制面');
  fs.mkdirSync(conf);
  const ai = { list: async () => ({ accounts: ['one','two'].map(slot => ({ slot, loggedIn: true })) }),
    quota: async (_, slot) => ({ data: { five_hour: { percent: slot === 'one' ? 5 : 50, resetsAt: Date.now() + 3600000 } } }) };
  const f = require('../flow.js')({ HOME: home, CONF_DIR: conf, edition: 'loop', localControl: true, getAi: () => ai }, { noTimers: true });
  const signer = require('../../local/window-sign.js').windowSigner(conf);
  const ui = require('../../local/node-console.js').controller(conf, () => 37690, async (p,b) => {
    const [code, r] = await f.handle(p, 'POST', new URLSearchParams(), () => ({ ...b, windowProof: signer.sign(b) }), 'console');
    assert.equal(code, 200, r.error);
  }, { callerDir: home });
  ui.bootstrap(require('../../local/caller-auth.js').readToken(home, true), signer);
  const post = (r, b) => f.nodes.handle('local-pc', '/node/' + r, { v: 1, ...b });
  await post('hello', { node: 'local-pc', platform: process.platform, version: 'test', accountSlots: true,
    concurrency: 1, requiresApproval: true, projects: [{ id: 'demo', label: '测试', path: home }], executors: [{ id: 'codex' }] });
  const input = { executor: 'codex', project: 'demo', model: 'fixture', prompt: '读说明' };
  const j = await f._t.create(input);
  const detail = async () => (await f.handle('/flow/job', 'GET', new URLSearchParams({ id: j.id }), () => ({}), 'console'))[1];
  const approve = start => ui.action({ action: 'approve', node: 'local-pc', start });
  const first = (await detail()).start;
  assert.equal(first.accountSlot, 'one');
  await approve(first);
  const [a] = (await post('poll', { running: [] })).jobs;
  assert.equal(a.accountSlot, 'one');
  await post('result', { id: j.id, attempt: a.attempt, status: 'failed', error: "You've hit your usage limit",
    answer: '', rounds: 1, verifies: [], files: [] });
  assert.equal(j.status, 'awaiting-start');
  const second = (await detail()).start;
  assert.equal(second.accountSlot, 'two');
  await assert.rejects(approve(first), /任务内容已经改变/);
  await approve(second);
  const [b] = (await post('poll', { running: [] })).jobs;
  assert.equal(b.attempt, a.attempt + 1);
  assert.equal(b.accountSlot, 'two');
  await post('result', { id: j.id, attempt: b.attempt, status: 'ok', answer: '完成', rounds: 1, verifies: [], files: [] });
  assert.equal(j.status, 'done');
  assert.equal((await f._t.create(input)).useAcc, 'two');
  f._t.saveNow();
});

test('隔离单的登录目录只取指定账号凭据，不带全局配置', async t => {
  const home = temp(t), prepare = require('../../local/win-box/job-home.js').prepare;
  for (const [tool, key, file] of [['claude','CLAUDE_CONFIG_DIR','.credentials.json'],['codex','CODEX_HOME','auth.json']]) {
    const source = path.join(home, '.' + tool + '-two'), ephemeral = path.join(home, 'job-' + tool);
    fs.mkdirSync(source);
    fs.writeFileSync(path.join(source, file), JSON.stringify({ access_token: 'fixture-' + tool }));
    fs.writeFileSync(path.join(source, 'settings.json'), '{}');
    const login = prepare(home, { executor: tool, accountSlot: 'two' }, ephemeral, { owner: home, read: fs.promises.readFile });
    assert.equal(path.dirname(login.vars[key]), ephemeral);
    assert.deepEqual(fs.readdirSync(login.vars[key]), [file]);
    assert.ok(login.sensitive('fixture-' + tool)); await login.refresh(false);
  }
});

test('本人身份跑 Claude 用当单临时配置目录，不带本人 settings.json，刷新后的登录写回账号目录', async t => {
  const home = temp(t), source = path.join(home, '.claude-two'), job = path.join(home, 'job.claude');
  fs.mkdirSync(source);
  const cred = path.join(source, '.credentials.json');
  fs.writeFileSync(cred, JSON.stringify({ claudeAiOauth: { accessToken: 'fixture-old' } }));
  fs.writeFileSync(path.join(source, 'settings.json'), JSON.stringify({ permissions: { allow: ['Bash(*)'] } }));
  const login = require('../../local/win-box/job-home.js').profileClaude({ executor: 'claude', accountSlot: 'two' }, job, home);
  assert.equal(login.vars.CLAUDE_CONFIG_DIR, job);
  assert.deepEqual(fs.readdirSync(job), ['.credentials.json']);
  assert.ok(login.sensitive('fixture-old'));
  // 执行者在当单目录里刷新了令牌：收尾写回账号目录，新令牌也进比对清单
  fs.writeFileSync(path.join(job, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'fixture-new' } }));
  await login.refresh(true);
  assert.match(fs.readFileSync(cred, 'utf8'), /fixture-new/);
  assert.ok(login.sensitive('fixture-new'));
  // 本人在这期间也刷新过：不覆盖
  fs.writeFileSync(path.join(job, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'fixture-third' } }));
  fs.writeFileSync(cred, JSON.stringify({ claudeAiOauth: { accessToken: 'fixture-mine' } }));
  await login.refresh(true);
  assert.match(fs.readFileSync(cred, 'utf8'), /fixture-mine/);
});

test('回环执行者检测以本机账号为准，默认号未登录时仍能发现已登录的命名号', async t => {
  const home = temp(t), dir = path.join(home, '节点'), bin = path.join(home, 'claude.cjs');
  fs.mkdirSync(dir);
  fs.writeFileSync(bin, "require('fs').writeSync(1,process.argv.includes('--version')?'1':JSON.stringify({loggedIn:false}));");
  const probe = require('../../local/node-executor.js').probe;
  assert.equal((await probe('claude', bin, dir, home, true)).loggedIn, false);
  fs.mkdirSync(path.join(home, '.claude-two'));
  fs.writeFileSync(path.join(home, '.claude-two', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'fixture' } }));
  assert.equal((await probe('claude', bin, dir, home, true)).loggedIn, true);
});

test('回环清理 Claude 登录进程支持明确的按平台结果', async t => {
  const home = temp(t);
  fs.mkdirSync(path.join(home, '.claude-two'));
  const a = require('../ai.js')({ HOME: home, CONF_DIR: home, NAME_RE: /^[\w-]+$/, loop: true,
    listSlotNames: () => ['default','two'], slotPaths: slot => ({ dir: path.join(home, '.claude-' + slot) }) });
  const [code, data] = await a.handle('/ai/account-reap', 'POST', new URLSearchParams(), () => ({ tool: 'claude', slot: 'two' }));
  // Windows 也能清扫（按占着账号目录的进程认，win32.js reapAccount）；空目录没人占，两边都关 0 个
  assert.equal(code, 200); assert.equal(data.stopped, 0);
});

test('Windows 移除前按占着账号目录的进程判断，目录走环境变量不拼进命令', () => {
  const { accountProcess } = require('../platform/win32.js');
  const dir = path.join(os.tmpdir(), 'slot two');
  function run(output) {
    return (exe, args, opts) => {
      assert.match(exe, /powershell\.exe$/i);
      assert.ok(args.includes('-NonInteractive'));
      assert.match(args.at(-1), /account-lockers\.ps1$/);
      assert.ok(!args.some(a => a.includes('slot two')));
      assert.equal(opts.env.VPSC_ACCOUNT_DIR, dir);
      return output;
    };
  }
  assert.equal(accountProcess('codex', 'custom-tool.exe', dir, run('[{"pid":42,"name":"codex.exe"}]\r\n')), '42，codex.exe');
  assert.equal(accountProcess('codex', 'custom-tool.exe', dir, run('[]')), '');
  // 本进程自己不算占用
  assert.equal(accountProcess('codex', '', dir, run(JSON.stringify([{ pid: process.pid, name: 'node.exe' }]))), '');
  assert.throws(() => accountProcess('codex', 'custom-tool.exe', dir, run('unexpected')), /无法核对/);
  assert.throws(() => accountProcess('codex', 'custom-tool.exe', dir, () => { throw Error('x'); }), /无法核对/);
});

test('Windows 只认这家自己的程序：路径里碰巧带 .claude 的 node 不算 Claude', () => {
  const { ownedBy } = require('../platform/win32.js');
  const bs = String.fromCharCode(92), w = (...p) => p.join(bs);
  assert.equal(ownedBy('agy', '', { name: 'agy.exe', cmd: 'agy.exe --bg-updater' }), true);
  assert.equal(ownedBy('claude', '', { name: 'node.exe', cmd: w('C:', 'Users', 'a', '.claude', 'tools', 'node.exe') + ' ' + w('local', 'server.js') }), false);
  assert.equal(ownedBy('claude', '', { name: 'node.exe', cmd: 'node ' + w('C:', 'npm', 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js') }), true);
  assert.equal(ownedBy('codex', '', { name: 'node.exe', cmd: 'node ' + w('C:', 'npm', 'node_modules', '@openai', 'codex', 'bin', 'codex.js') }), true);
  assert.equal(ownedBy('codex', '', { name: 'node.exe', cmd: 'node ' + w('G:', 'codex-notes', 'x.js') }), false);
  const bin = w('D:', 'Tools', 'my-codex.exe');
  assert.equal(ownedBy('codex', bin, { name: 'my-codex.exe', path: bin.toUpperCase() }), true);
  assert.equal(ownedBy('codex', '', { name: 'explorer.exe', path: w('C:', 'Windows', 'explorer.exe') }), false);
});

test('Windows 清扫只结束占着账号目录的这家程序，别的占用者留给移除时拦下', async () => {
  const { reapAccount } = require('../platform/win32.js');
  const lockers = [{ pid: 101, name: 'agy.exe', cmd: 'agy.exe --bg-updater' }, { pid: 102, name: 'explorer.exe' },
    { pid: 103, name: 'codex.exe' }];
  const killed = [], gone = new Set();
  const r = await reapAccount('agy', '', 'X', { query: () => JSON.stringify(lockers),
    kill: pid => { killed.push(pid); gone.add(pid); }, alive: pid => !gone.has(pid), wait: async () => {} });
  assert.deepEqual(killed, [101]);
  assert.equal(r.stopped, 1);
  await assert.rejects(() => reapAccount('agy', '', 'X', { query: () => 'bad' }), /无法核对/);
});

test('Windows 登录窗口不把账号目录当工作目录（防后台进程锁目录）', async () => {
  const { login } = require('../platform/account-cli.js');
  let opts;
  await login('agy', path.join(os.tmpdir(), 'slot-x'), 'agy.exe', true, (exe, args, o) => {
    opts = o; const child = new (require('events'))(); setImmediate(() => child.emit('exit', 0)); return child;
  });
  assert.equal(opts.cwd, os.tmpdir());
  await login('agy', '/home/u/.agy-homes/x', 'agy', false, (exe, args, o) => {
    opts = o; const child = new (require('events'))(); setImmediate(() => child.emit('exit', 0)); return child;
  });
  assert.equal(opts.cwd, '/home/u/.agy-homes/x');
});

test('窗口手动标记额度用完后下一单避开该号', async t => {
  const home = temp(t), ai = { list: async () => ({ accounts: [{slot:'one',loggedIn:true},{slot:'two',loggedIn:true}] }),
    quota: async () => ({ data: { five_hour: { percent: 15, resetsAt: Date.now() + 3600000 } } }) };
  const f = require('../flow.js')({ HOME: home, CONF_DIR: home, edition: 'loop', localControl: true, getAi: () => ai }, { noTimers: true });
  const mark = source => f.handle('/flow/cool', 'POST', new URLSearchParams(), () => ({ action: 'exhausted', tool: 'codex', slot: 'one' }), source);
  assert.equal((await mark('client'))[0], 403);
  assert.equal((await mark('console'))[0], 200);
  assert.equal((await f._t.chooseAccount({ account:'auto', executor:'codex', mode:'read', log:'' })).slot, 'two');
  f._t.saveNow();
});

test('锁定验收文件的核对在收到执行规格前就能完成', async t => {
  const a = require('./helpers/home-node.js').fixture(t);
  const file = '从未提交.js';
  const missing = await require('../../local/node-work.js').missingLock(a.config.projects[0], a.dir, [file]);
  assert.equal(missing, file);
});

test('本机节点保留低权限模式的外部来源限制，旧登录入口不能写入节点状态目录', async t => {
  const dir = temp(t);
  const err = require('../node-proto.js').dispatchError({ why: '来自 GitHub' },
    { name: 'local-pc', platform: 'win32', sandboxed: 'account' }, 'loop');
  assert.match(err.message, /来自 GitHub.*本机版只接/);
  const ui = require('../../local/node-console.js').controller(dir, () => 37690, null, { loop: true });
  await assert.rejects(ui.action({ action: 'login', executor: 'claude' }), /AI 账号/);
});

test('裁剪覆盖巡检、对话切号和闲时取活入口，包括窗口代理别名', () => {
  const { table, routeFeature, enabled, excluded } = require('../features.js');
  for (const [route, key] of [['/flow/chat-auto-switch', 'chat'], ['/flow/chat', 'chat'], ['/flow/chats', 'chat'], ['/flow/chat-cmds', 'chat'], ['/flow/idle-sources', 'acctPick']]) {
    for (const prefix of ['', '/api', '/api/vps']) assert.equal(routeFeature(prefix + route), key);
  }
  assert.ok(!excluded(enabled('loop')).includes('remote/flow-patrol.js'));
  // 主控对话从终端里拆出来：回环版带上 flow-chat.js，终端相关的照旧裁掉
  assert.ok(enabled('loop').chat && !enabled('loop').term);
  assert.ok(!excluded(enabled('loop')).includes('remote/flow-chat.js'));
  assert.ok(excluded(enabled('loop')).includes('remote/sessions.js'));
  for (const [name, feature] of Object.entries(table)) {
    for (const route of feature.routes) {
      for (const edition of ['personal', 'product']) {
        assert.equal(Boolean(enabled(edition)[routeFeature(route)]), feature[edition], edition + ' ' + name + ' ' + route);
      }
    }
  }
});

test('挑号或额度关闭仍可手选账号，关闭多账号不能把请求中的账号记入账本', async t => {
  const home = temp(t);
  for (const key of ['accounts', 'quotaProbe', 'acctPick']) {
    const conf = fs.mkdtempSync(path.join(home, 'flow-'));
    const features = require('../features.js').enabled('loop');
    delete features[key];
    const f = require('../flow.js')({ HOME: home, CONF_DIR: conf, localControl: true, edition: 'loop', features,
      getAi: () => { throw Error('不应查额度'); } }, { noTimers: true });
    await f.nodes.register({ action: 'add', name: 'local-pc' });
    await f.nodes.handle('local-pc', '/node/hello', { v: 1, node: 'local-pc', version: '1', platform: process.platform,
      accountSlots: true, concurrency: 1, requiresApproval: true, projects: [{ id: 'demo', path: home, label: '测试' }], executors: [{ id: 'claude' }] });
    const j = await f._t.create({ executor: 'claude', project: 'demo', model: 'test', prompt: '读说明', account: 'two' });
    const result = (await f.handle('/flow/job', 'GET', new URLSearchParams({ id: j.id }), () => ({}), 'console'))[1];
    assert.equal(result.start.accountSlot, key === 'accounts' ? undefined : 'two');
    assert.equal(result.account || '', key === 'accounts' ? '' : 'two');
    f._t.saveNow();
  }
});

test('Codex 查询失败时不把官方 CLI 输出的凭据带到看板', async t => {
  const home = temp(t), account = path.join(home, '.codex'), bin = path.join(home, 'codex.cjs');
  fs.mkdirSync(account);
  const marker = 'fixture-access-54321';
  fs.writeFileSync(path.join(account, 'auth.json'), JSON.stringify({ tokens: { access_token: marker } }));
  fs.writeFileSync(path.join(home, 'node.json'), JSON.stringify({ executors: { codex: { bin } } }));
  fs.writeFileSync(bin, `process.stdin.resume(); process.stdin.once('data', () => {
    const key=JSON.parse(require('fs').readFileSync(require('path').join(process.env.CODEX_HOME,'auth.json'))).tokens.access_token;
    for(const id of [2,3]) require('fs').writeSync(1,JSON.stringify({id,error:{message:key}})+'\\n');
  });`);
  const a = require('../ai.js')({ HOME: home, CONF_DIR: home, loop: true, NAME_RE: /^[\w-]+$/ });
  const response = await a.handle('/ai/quota', 'GET', new URLSearchParams({ tool: 'codex' }), () => ({}));
  assert.equal(response[1].error, 'query_failed');
  assert.ok(!JSON.stringify(response).includes(marker));
});

test('回环只给新增账号建立本人私有目录，已有默认号不重新授权', async t => {
  const home = temp(t), tightened = [];
  const platform = require('../platform/index.js');
  t.mock.method(platform, 'privateDir', dir => {
    tightened.push(dir);
    fs.mkdirSync(dir, { recursive: true });
  });
  const ai = require('../ai.js')({ HOME: home, CONF_DIR: home, loop: true, NAME_RE: /^[\w-]+$/, loginConsole: async () => {} });
  const call = (name, b) => ai.handle('/ai/' + name, 'POST', new URLSearchParams(), () => b);
  const def = path.join(home, '.codex');
  fs.mkdirSync(def);
  await call('accounts', { tool: 'codex', name: 'one' });
  await call('login', { tool: 'codex', slot: 'default' });
  assert.deepEqual(tightened, [path.join(home, '.codex-one')]);
});

test('回环项目白名单排除反重力账号和账号回收站', t => {
  const a = require('./helpers/home-node.js').fixture(t);
  for (const name of ['.agy-homes', '.vpsc-account-trash']) {
    const parent = path.join(a.temp, name), repo = path.join(parent, 'two');
    fs.mkdirSync(parent);
    copyDir(a.root, repo);
    assert.throws(() => require('../../local/node-config.js').projectRoot(repo, a.dir, a.temp, true), /受保护目录/);
  }
});

test('关闭账号管理和订阅额度时，读取会话统计不加载账号管理模块', t => {
  const home = temp(t);
  const script = `const f=require('./remote/features'), home=process.argv[1];
    f.table.accounts.loop=f.table.quotaProbe.loop=false;
    const ai=require('./remote/ai')({HOME:home,CONF_DIR:home,loop:true,features:f.enabled('loop')});
    ai.handle('/ai/stats','GET',new URLSearchParams({tool:'codex'})).then(() => {
      require('fs').writeSync(1,JSON.stringify(Object.keys(require.cache).map(f=>require('path').basename(f))));
    });`;
  const loaded = JSON.parse(cp.execFileSync(process.execPath, ['-e',script,home], { cwd: root, encoding: 'utf8', stdio: ['ignore','pipe','pipe'] }));
  assert.ok(loaded.includes('codex-usage-files.js'));
  assert.ok(!loaded.includes('account-dedupe.js'));
  assert.ok(!loaded.includes('account-procs.js'));
});

test('官方登录窗口不继承其它账号的 API key 或 OAuth 令牌', async t => {
  const keys = ['CODEX_API_KEY','CLAUDE_CODE_OAUTH_TOKEN','GEMINI_API_KEY','GOOGLE_API_KEY'];
  const previous = new Map(keys.map(k => [k, process.env[k]]));
  try {
    for (const k of keys) process.env[k] = 'fixture-inherited-key';
    const { EventEmitter } = require('node:events');
    await require('../platform/account-cli.js').login('codex', temp(t), process.execPath, false, (_file, _args, opts) => {
      for (const key of keys) assert.equal(opts.env[key], undefined);
      const child = new EventEmitter();
      process.nextTick(() => child.emit('exit', 0));
      return child;
    });
  } finally {
    for (const [key, value] of previous) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
});

test('并发节点单分别预留可用账号，取消待签单释放预留', async t => {
  const home = temp(t);
  const ai = { list: async () => ({ accounts: ['one','two'].map(slot => ({ slot, loggedIn: true })) }),
    quota: async () => ({ data: { five_hour: { percent: 85, resetsAt: Date.now() + 1800000 } } }) };
  const f = require('../flow.js')({ HOME: home, CONF_DIR: home, edition: 'loop', localControl: true, getAi: () => ai }, { noTimers: true });
  await f.nodes.register({ action: 'add', name: 'local-pc' });
  await f.nodes.handle('local-pc', '/node/hello', { v: 1, node: 'local-pc', version: '1', platform: process.platform,
    accountSlots: true, concurrency: 2, requiresApproval: true, projects: [{ id: 'demo', path: home, label: '项目' }], executors: [{ id: 'codex' }] });
  const input = { executor: 'codex', project: 'demo', model: 'test', prompt: '读说明' };
  const first = await f._t.create(input), second = await f._t.create(input);
  assert.notEqual(first.useAcc, second.useAcc);
  await f.handle('/flow/action', 'POST', new URLSearchParams(), () => ({ action: 'cancel', id: first.id }), 'console');
  assert.equal((await f._t.create(input)).useAcc, first.useAcc);
  assert.ok(!f.accounts.inUse('codex', first.useAcc)?.includes(first.id));
  f._t.saveNow();
});

test('影响面确认后的主单也把选中账号纳入开跑签名', async t => {
  const home = temp(t), sign = require('./fixtures/window.js').testWindow(home);
  const hash = text => require('node:crypto').createHash('sha256').update(text).digest('hex');
  const ai = { list: async () => ({ accounts: [{ slot:'two',loggedIn:true }] }), quota: async () => ({}) };
  const f = require('../flow.js')({ HOME:home, CONF_DIR:home, edition:'loop', localControl:true, getAi:() => ai }, { noTimers:true });
  await f.nodes.register(sign({ action:'add',name:'local-pc',id:'local-pc' }));
  const text = JSON.stringify({ version:1, rules:[{ id:'core',title:'评分',keywords:['评分'],paths:['core.js'],impact:true }] });
  await f.nodes.handle('local-pc','/node/hello',{ v:1,node:'local-pc',version:'1',platform:process.platform,accountSlots:true,
    concurrency:1,requiresApproval:true,projects:[{ id:'demo',label:'项目',path:home,redlines:{ text,sha256:hash(text) } }],executors:[{ id:'codex' }] });
  const j = await f._t.create({ executor:'codex',project:'demo',model:'test',mode:'write',prompt:'改评分',batch:false });
  assert.equal(j.status,'awaiting-impact');
  j.impact = { text:'只改评分函数', by:j.impactChild, at:Date.now() };
  const [code, result] = await f.handle('/flow/action','POST',new URLSearchParams(),() => sign({ action:'impact-approve',id:j.id,sha256:hash(j.impact.text) }),'console');
  assert.equal(code,200,result.error);
  assert.equal(j.status,'awaiting-start');
  assert.equal(j.useAcc,'two');
  f._t.saveNow();
});

test('关闭挑号时桥仍能指定账号，派单表不显示自动挑号建议', async () => {
  const features = require('../features.js'), file = require.resolve('../flow-mcp.js');
  const prev = features.table.acctPick.personal;
  try {
    features.table.acctPick.personal = false;
    delete require.cache[file];
    const dispatch = require(file).TOOLS.find(t => t.inputSchema.properties?.account && t.inputSchema.properties?.executor);
    assert.ok(dispatch, '多账号仍开启，应能指定账号');
    assert.doesNotMatch(dispatch.inputSchema.properties.account.description, /自动挑|额度/);
  } finally {
    features.table.acctPick.personal = prev;
    delete require.cache[file];
  }
});

test('回环已选择低权限账户时体检失败不以本人身份接单', async t => {
  const a = require('./helpers/home-node.js').fixture(t);
  require('../../local/node-config.js').save(a.dir, { ...a.config, isolation:'account' });
  const previous = process.env.VPSC_EDITION;
  process.env.VPSC_EDITION = 'loop';
  t.after(() => { if (previous === undefined) delete process.env.VPSC_EDITION; else process.env.VPSC_EDITION = previous; });
  const worker = require('../../local/node-agent.js').agent({ dir:a.dir, hostPlatform:'win32',
    inspect: () => ({ codex:{ installed:true, loggedIn:true } }), inspectIsolation: () => ({ items:[{ ok:false }] }),
    post: async (route, body) => {
      if (route === 'hello') { assert.deepEqual(body.executors, []); return { leaseMs:1000 }; }
      return { jobs:[], cancel:[], apply:[] };
    } });
  t.after(worker.stop);
  await worker.step();
});

test('Windows 反重力支持创建、打开独立槽位，未登录的号没有额度', async t => {
  const home = temp(t), calls = [];
  const platform = { ...require('../platform/win32.js'), windows: true, privateDir() {}, importAgyDefault() {},
    accountExecutable: () => process.execPath, loginConsole: async (_, dir) => calls.push(dir) };
  const a = require('../ai.js')({ HOME: home, CONF_DIR: home, loop: true, NAME_RE: /^[\w-]+$/, platform, log() {} });
  const q = new URLSearchParams({ tool: 'agy', slot: 'two' });
  const list = (await a.handle('/ai/accounts', 'GET', q))[1];
  assert.equal(list.notice, undefined);
  assert.equal(list.accounts[0].issue, 'default 号还没登录');
  assert.equal((await a.handle('/ai/login', 'POST', q, () => ({ tool: 'agy', slot: 'two' })))[0], 404);
  assert.equal((await a.handle('/ai/accounts', 'POST', q, () => ({ tool: 'agy', name: 'two' })))[0], 200);
  assert.equal((await a.handle('/ai/quota', 'GET', q))[1].error, 'not_logged_in');
  assert.equal((await a.handle('/ai/login', 'POST', q, () => ({ tool: 'agy', slot: 'two' })))[0], 200);
  assert.deepEqual(calls, [path.join(home, '.agy-homes', 'two')]);
  await new Promise(resolve => setImmediate(resolve));
});

test('回环包带在线更新器，排除仅在 VPS 触发的渲染、通知脚本', () => {
  const f = require('../features.js');
  const excluded = f.excluded(f.enabled('loop'));
  assert.ok(!excluded.includes('local/update.js'), '回环版也走在线更新（独立更新源 loopFeed）');
  for (const file of ['remote/vpsc-render.js','remote/vpsc-notify.js','remote/notify-hook.js']) {
    assert.ok(excluded.includes(file), file);
    assert.ok(!f.excluded(f.enabled('product')).includes(file), file);
  }
  for (const sub of ['state','check','install'])
    assert.equal(f.routeFeature('/api/update/' + sub),'productUpdate');
});

test('由窗口参数选回环时，保存项目设置同样挡住命名账号目录', async t => {
  const a = require('./helpers/home-node.js').fixture(t);
  const repo = path.join(a.temp, '.codex-private');
  copyDir(a.root, repo);
  const config = { ...a.config, name:'local-pc', projects:[{ ...a.config.projects[0], path:repo }] };
  const ui = require('../../local/node-console.js').controller(a.dir, () => 37690, null, { loop:true });
  await assert.rejects(ui.action({ action:'save',config }), /受保护目录/);
});

test('节点派单和手动冷却返回前已写完 events.jsonl 与 usage.jsonl', async t => {
  const home = temp(t), conf = path.join(home, '控制面');
  fs.mkdirSync(conf);
  const ai = { list: async () => ({ accounts: ['one', 'two'].map(slot => ({ slot, loggedIn: true })) }),
    quota: async (_, slot) => ({ data: { five_hour: { percent: slot === 'one' ? 5 : 50, resetsAt: Date.now() + 3600000 } } }) };
  const f = require('../flow.js')({ HOME: home, CONF_DIR: conf, edition: 'loop', localControl: true, getAi: () => ai }, { noTimers: true });
  const signer = require('../../local/window-sign.js').windowSigner(conf);
  const ui = require('../../local/node-console.js').controller(conf, () => 37690, async () => {}, { callerDir: home });
  ui.bootstrap(require('../../local/caller-auth.js').readToken(home, true), signer);
  await f.nodes.handle('local-pc', '/node/hello', { v: 1, node: 'local-pc', platform: process.platform, version: 'test',
    accountSlots: true, concurrency: 1, requiresApproval: true,
    projects: [{ id: 'demo', label: '测试', path: home }], executors: [{ id: 'codex' }] });

  const append = fs.appendFile;
  let pending = 0;
  t.mock.method(fs, 'appendFile', (file, ...args) => {
    const base = path.basename(String(file));
    if (base !== 'events.jsonl' && base !== 'usage.jsonl') return append(file, ...args);
    const done = args.pop();
    pending++;
    setImmediate(() => append(file, ...args, err => { pending--; done(err); }));
  });

  await f._t.create({ executor: 'codex', project: 'demo', model: 'fixture', prompt: '读说明' });
  assert.equal(pending, 0, '派单返回时仍有未落盘的 events/usage 写入');
  assert.match(fs.readFileSync(path.join(conf, 'events.jsonl'), 'utf8'), /等你允许在 local-pc 上跑/);
  assert.match(fs.readFileSync(path.join(conf, 'flow', 'usage.jsonl'), 'utf8'), /"kind":"suggest"/);

  const [code] = await f.handle('/flow/cool', 'POST', new URLSearchParams(),
    () => ({ action: 'exhausted', tool: 'codex', slot: 'one' }), 'console');
  assert.equal(code, 200);
  assert.equal(pending, 0, '手动冷却返回时仍有未落盘的 usage 写入');
  assert.match(fs.readFileSync(path.join(conf, 'flow', 'usage.jsonl'), 'utf8'), /"kind":"cool"/);
  f._t.saveNow();
});

test('回环页面没有发行版设置页的版本行：收到更新状态不崩（1.2.2 白屏），有新版本时左栏出提示', () => {
  const vm = require('node:vm');
  const src = fs.readFileSync(path.join(__dirname, '..', '..', 'local', 'public', 'app.js'), 'utf8');
  const fn = src.match(/^function renderUpdate\(u\) \{[\s\S]*?\n\}/m);
  assert.ok(fn, 'app.js 里找得到 renderUpdate');
  const pill = { hidden: true, textContent: '' };
  const ctx = { $: (sel) => (sel === '#upd-pill' ? pill : null), S: {}, toast() {}, fmtTime: String };
  vm.runInNewContext(fn[0] + '\nrenderUpdate(U);', { ...ctx, U: { enabled: true, available: true, current: '1.2.2', latest: { version: '1.2.3' }, dl: { state: 'idle' } } });
  assert.equal(pill.hidden, false);
  assert.match(pill.textContent, /1\.2\.3/);
  const shell = fs.readFileSync(path.join(__dirname, '..', '..', 'local', 'public', 'loop', 'loop-shell.js'), 'utf8');
  assert.match(shell, /id="lp-upd" data-act="upd-show"/, '左栏有点了就更新的按钮');
  assert.match(shell, /getElementById\('upd-pill'\)/, '照抄顶栏那条的显隐和文字');
});
