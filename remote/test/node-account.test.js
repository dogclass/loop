'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { fixture, write } = require('./helpers/home-node.js');
const account = require('../../local/win-box/account.js');
const { prepare, opencodeEntry, opencodeProviders } = require('../../local/win-box/job-home.js');
const { argsFor, executorEnv } = require('../../local/node-executor.js');
const cfg = require('../../local/node-config.js');
const { agent } = require('../../local/node-agent.js');
const { runJob, sweep } = require('../../local/node-work.js');
const proto = require('../node-proto.js');
const nodes = require('../flow-nodes.js');

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'board13-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}
test('放行清单按安装层级计算，拒绝放行整盘及状态目录', () => {
  const apps = 'C:\\Users\\Li\\AppData\\Local';
  const executors = {
    codex: { bin: 'E:\\Codex\\vendor\\x86_64-pc-windows-msvc\\bin\\codex.exe' },
    claude: { bin: apps + '\\Programs\\claude-code\\node_modules\\a\\bin\\claude.exe' },
    opencode: { bin: apps + '\\Programs\\Open Code\\resources\\opencode.exe' },
    agy: { bin: 'D:\\Tools\\agy\\agy.exe' },
  };
  const allow = git => account.allowDirs({ executors }, 'C:\\tools\\node\\node.exe', git, apps, 'E:\\demo\\.state');
  assert.deepEqual(allow('E:\\git\\CMD\\git.exe'), ['C:\\tools\\node', 'E:\\git', 'E:\\Codex',
    apps + '\\Programs\\claude-code', apps + '\\Programs\\Open Code', 'D:\\Tools\\agy']);
  assert.ok(allow('C:\\tools\\bin\\git.exe').includes('C:\\tools\\bin'));
  assert.ok(allow('E:\\Git\\ucrt64\\bin\\git.exe').includes('E:\\Git'));
  assert.ok(allow('E:\\Git\\mingw64\\bin\\git.exe').includes('E:\\Git'));
  assert.ok(allow('E:\\Git\\usr\\bin\\git.exe').includes('E:\\Git'));
  executors.agy.bin = 'E:\\tool.exe'; assert.throws(() => allow(), /放行目录/);
  executors.agy.bin = 'E:\\demo\\bin.exe'; assert.throws(() => allow(), /放行目录/);
  executors.agy.bin = 'D:\\Tools\\agy\\agy.exe';
  const resolve = p => p === 'D:\\Tools\\agy' ? 'E:\\demo\\.state' : p;
  assert.throws(() => account.allowDirs({ executors }, 'C:\\Node\\node.exe', '', apps, 'E:\\demo\\.state', resolve), /节点状态/);
  assert.throws(() => account.allowDirs({ executors }, 'C:\\Node\\node.exe', '', apps, '', undefined, 'D:\\Tools\\agy\\auth'), /个人凭据/);
  // Node 装在 ~/.claude/tools 下：只放行该安装目录；放行范围包住 ~/.claude 或整个本人目录仍拒绝。
  const node = 'C:\\Users\\Li\\.claude\\tools\\node-v22\\node.exe';
  assert.ok(account.allowDirs({ executors }, node, '', apps, 'E:\\demo\\.state').includes('C:\\Users\\Li\\.claude\\tools\\node-v22'));
  assert.throws(() => account.allowDirs({ executors }, 'C:\\Users\\Li\\node.exe', '', apps, 'E:\\demo\\.state'), /个人凭据/);
  assert.throws(() => account.allowDirs({ executors }, 'C:\\Users\\Li\\.claude\\node.exe', '', apps, 'E:\\demo\\.state'), /个人凭据/);
});
test('off 保留四家原始参数和环境，account 只给助手传当单路径', t => {
  const previous = process.env.OPENCODE_CONFIG_CONTENT;
  delete process.env.OPENCODE_CONFIG_CONTENT;
  t.after(() => { if (previous !== undefined) process.env.OPENCODE_CONFIG_CONTENT = previous; });
  const cwd = 'D:\\node\\work\\j-1', home = cwd + '.runner-home';
  const env = cfg.cleanEnv(), project = { verify: [] };
  for (const executor of cfg.ids) {
    const spec = { executor, model: '', effort: '', mode: 'read' };
    const linux = { windows: false };
    const normal = argsFor(spec, project, cwd, 'p', undefined, undefined, linux);
    // Windows 本人身份（不进账户沙箱）的 OpenCode 也要 --standalone，其余三家不受影响
    const winOwner = argsFor(spec, project, cwd, 'p', undefined, undefined, { windows: true });
    assert.deepEqual(winOwner, executor === 'opencode' ? ['run', '--standalone', ...normal.slice(1)] : normal);
    const hook = JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: process.execPath,
      args: [require.resolve('../../local/node-claude-permission.js'), cwd, 'W10='], onFailure: 'block' }] }] } });
    const original = {
      codex: ['exec', '--json', '--skip-git-repo-check', '-c', 'sandbox_mode="' +
        (process.platform === 'win32' ? 'danger-full-access' : 'read-only') + '"', '-C', cwd, '--', 'p'],
      claude: ['-p', 'p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'plan',
        '--tools', 'Read,Glob,Grep', '--strict-mcp-config', '--setting-sources', 'user', '--settings', hook],
      agy: ['--mode', 'plan', '-p', 'p'],
      opencode: ['run', '--format', 'json', '--agent', 'plan', '--', 'p'],
    };
    assert.deepEqual(normal, original[executor]);
    assert.deepEqual(argsFor(spec, project, cwd, 'p', undefined, false, linux), normal);
    const expectedEnv = { ...env };
    if (executor === 'claude') {
      expectedEnv.CLAUDE_CONFIG_DIR = path.join('state', 'claude-node');
      delete expectedEnv.CLAUDECODE;
    }
    if (executor === 'opencode') expectedEnv.OPENCODE_CONFIG_CONTENT = '{"permission":{"external_directory":"deny"}}';
    if (executor === 'agy') expectedEnv.AGY_CLI_DISABLE_AUTO_UPDATE = 'true';
    assert.deepEqual(executorEnv(executor, 'state'), expectedEnv);
    const isolated = argsFor(spec, project, cwd, 'p', undefined, true);
    assert.equal(isolated.includes('--standalone'), executor === 'opencode');
    if (executor === 'claude') {
      const index = isolated.indexOf('--settings') + 1;
      const hookArgs = JSON.parse(isolated[index]).hooks.PreToolUse[0].hooks[0].args;
      assert.ok(!hookArgs.includes(require.resolve('../../local/node-claude-permission.js')));
      assert.deepEqual(isolated.map((v, i) => i === index ? normal[index] : v), normal);
    } else assert.deepEqual(isolated.filter(a => a !== '--standalone'), normal);
    const [box, argv] = account.boxed('state', cwd, { HOME: home }, 'bin', isolated);
    assert.equal(box, path.join('state', 'vpsc-box.exe'));
    assert.deepEqual(argv, ['--cwd', cwd, '--env', 'HOME=' + home, '--', 'bin', ...isolated]);
  }
  assert.deepEqual(account.boxEnv({ PATH: 'tools', OPENAI_API_KEY: 'fake', SSH_AUTH_SOCK: 'x', CODEX_HOME: 'owner' }), { PATH: 'tools' });
});

test('Claude 在拒绝盘外运行同一 Bash 钩子，核对副本及允许命令', async t => {
  const dir = temp(t);
  const settings = require('../../local/node-claude-permission.js');
  const { run } = require('../../local/node-executor.js');
  for (const isolated of [false, true]) {
    const hook = JSON.parse(settings.claudeSettings(dir, ['node check.js'], isolated)).hooks.PreToolUse[0].hooks[0];
    for (const [cwd, command, code] of [[dir, 'node check.js', 0], [dir, 'git status', 0], [dir, 'git push', 2], [path.dirname(dir), 'git status', 2]]) {
      const r = await run(hook.command, hook.args, { cwd: dir, input: JSON.stringify({ tool_name: 'Bash', cwd, tool_input: { command } }) });
      assert.equal(r.code, code);
    }
  }
});
test('体检和凭据读回的助手也随节点退出，助手从状态目录启动', async t => {
  const dir = temp(t), cwd = path.join(dir, 'work'), vars = { HOME: cwd };
  const probe = "require('node:fs').writeFileSync(1, JSON.stringify([process.cwd(),process.env.VPSC_BOX_PARENT]))";
  t.mock.method(account, 'boxed', (state, childDir, env, bin, args) => {
    assert.equal(state, dir);
    assert.equal(childDir, cwd);
    assert.deepEqual(env, vars);
    assert.equal(bin, process.execPath);
    assert.deepEqual(args, ['--version']);
    return [bin, ['-e', probe]];
  });
  const r = await account.asRunner(dir, process.execPath, ['--version'], { cwd, vars });
  assert.equal(r.code, 0);
  const [helperCwd, parent] = JSON.parse(r.stdout);
  assert.equal(fs.realpathSync.native(helperCwd), fs.realpathSync.native(dir));
  assert.equal(parent, String(process.pid));
});
test('四家只复制当单登录文件，轮换才写回，保留并发更新', async t => {
  const dir = temp(t), owner = path.join(dir, 'owner');
  const read = async f => fs.readFileSync(f);
  const relative = {
    codex: 'codex/auth.json', claude: 'claude/.credentials.json',
    agy: '.gemini/antigravity-cli/antigravity-oauth-token', opencode: '.local/share/opencode/auth.json',
  };
  for (const executor of cfg.ids) {
    const home = path.join(dir, executor), spec = { executor, model: 'selected/model' };
    const original = JSON.stringify({ token: { access_token: 'example-' + executor } });
    const changed = JSON.stringify({ token: { access_token: 'rotation-' + executor } });
    const codex = path.join(owner, 'custom-codex');
    const src = executor === 'claude' ? path.join(dir, 'claude-node/.credentials.json') : path.join(codex, 'auth.json');
    write(dir, path.relative(dir, src), original);
    fs.utimesSync(src, 1000, 1000);
    const entries = { selected: { type: 'api', key: 'example-opencode' }, other: { type: 'api', key: 'other-secret' } };
    write(owner, '.local/share/opencode/auth.json', JSON.stringify(entries));
    let vault = Buffer.from(original, 'utf16le'), writes = 0;
    const credential = (op, bytes) => {
      assert.equal(executor, 'agy');
      if (op === 'read') return vault;
      writes++; vault = bytes;
    };
    const login = prepare(dir, spec, home, { owner, codex, credential, read });
    const file = path.join(home, relative[executor]);
    assert.deepEqual(fs.readdirSync(home), [relative[executor].split('/')[0]]);
    assert.deepEqual(JSON.parse(fs.readFileSync(file)), executor === 'opencode' ? { selected: entries.selected } : JSON.parse(original));
    assert.equal(login.vars.HOME, home);
    assert.ok(login.sensitive('example-' + executor));
    assert.ok(!JSON.stringify(login.vars).includes('example-'));
    assert.ok(!Object.hasOwn(login.vars, 'XDG_DATA_HOME'));
    await login.refresh(true);
    assert.equal(fs.statSync(src).mtimeMs, 1000000); assert.equal(writes, 0);
    fs.writeFileSync(file, changed);
    await login.refresh(true);
    if (executor === 'opencode') assert.deepEqual(JSON.parse(fs.readFileSync(path.join(owner, '.local/share/opencode/auth.json'))), entries);
    else {
      assert.ok(login.sensitive('rotation-' + executor));
      if (executor === 'agy') { assert.equal(writes, 1); assert.equal(vault.toString('utf16le'), changed); }
      else {
        assert.equal(fs.readFileSync(src, 'utf8'), changed);
        fs.writeFileSync(src, original + '\n'); await login.refresh(true);
        assert.equal(fs.readFileSync(src, 'utf8'), original + '\n');
      }
    }
  }
});
test('反重力刷新后的令牌在新账户凭据库里：以它为准写回，没有条目才读令牌文件；开跑前和收尾都清', async t => {
  const dir = temp(t), home = path.join(dir, 'agy');
  const original = JSON.stringify({ token: { access_token: 'example-agy' } });
  const rotated = JSON.stringify({ token: { access_token: 'rotation-agy' } });
  let vault = Buffer.from(original, 'utf16le'), writes = 0, runner = null, cleared = 0;
  const credential = (op, bytes) => { if (op === 'read') return vault; writes++; vault = bytes; };
  const login = prepare(dir, { executor: 'agy' }, home, {
    credential, runnerVault: async () => runner, clear: async d => { assert.equal(d, dir); cleared++; },
  });
  // 读令牌文件的退路会以新账户读回，这里没有助手；条目不存在时由它报错，证明走了退路。
  await assert.rejects(login.refresh(false), /无法核对或写回/);
  runner = Buffer.from(original, 'utf16le');
  await login.refresh(true); assert.equal(writes, 0);
  runner = Buffer.from('﻿' + rotated + '\0', 'utf16le');
  await login.refresh(true);
  assert.equal(writes, 1);
  assert.equal(vault.toString('utf16le'), rotated);
  assert.ok(login.sensitive('rotation-agy'));
  await login.start(); await login.finish(); assert.equal(cleared, 2);
});
test('OpenCode 只读查询当单 provider，未命中才读 auth.json', t => {
  const dir = temp(t), store = path.join(dir, '.local/share/opencode');
  write(store, 'auth.json', JSON.stringify({ fallback: { type: 'api', key: 'fallback-value' } }));
  assert.equal(opencodeEntry(dir, 'fallback').key, 'fallback-value');
  let sqlite;
  try { sqlite = require('node:sqlite'); }
  catch (e) {
    // Node 18 也运行文件回退测试，存在数据库时需要有内置 SQLite 的 Node。
    assert.equal(e.code, 'ERR_UNKNOWN_BUILTIN_MODULE');
    write(store, 'opencode.db', '');
    assert.throws(() => opencodeEntry(dir, 'example'), { code: e.code });
    return;
  }
  const db = new sqlite.DatabaseSync(path.join(store, 'opencode.db'));
  db.exec('CREATE TABLE credential (id TEXT PRIMARY KEY, integration_id TEXT, value TEXT, active INTEGER, time_created INTEGER)');
  const insert = db.prepare('INSERT INTO credential VALUES (?, ?, ?, ?, ?)');
  for (const id of ['first', 'other']) insert.run('old-' + id, id, JSON.stringify({ type: 'key', key: id + '-value' }), 1, 100);
  insert.run('second', 'first', JSON.stringify({ type: 'key', key: 'inactive' }), 0, 200);
  db.close();
  assert.deepEqual(opencodeEntry(dir, 'first'), { type: 'api', key: 'first-value' });
  assert.equal(opencodeEntry(dir, 'fallback').key, 'fallback-value');
  assert.equal(opencodeEntry(dir, "x' OR 1=1 --"), undefined);
  // 单子没指定模型：本人存过的全部 provider 都交给当单（只给空凭据 OpenCode 会退回自带免费线路）
  assert.deepEqual(opencodeProviders(dir).sort(), ['fallback', 'first', 'other']);
  const home = path.join(dir, 'job-home');
  prepare(dir, { executor: 'opencode' }, home, { owner: dir });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, '.local/share/opencode/auth.json'))), {
    first: { type: 'api', key: 'first-value' }, other: { type: 'api', key: 'other-value' }, fallback: { type: 'api', key: 'fallback-value' } });
});

test('任一体检项失败即撤回 hello 标记，控制面只展示且继续拒绝外部单', async t => {
  const dir = temp(t), node = 'pc';
  const control = nodes({ dir, jobs: () => [], local: () => ({ name: 'vps' }) });
  await control.register({ action: 'add', name: node });
  write(dir, 'runner-change.json', '{"phase":"ready"}');
  const executors = Object.fromEntries(cfg.ids.map(id => [id, { bin: '' }]));
  const checks = Object.fromEntries(cfg.ids.map(id => [id, { installed: true, loggedIn: true }]));
  for (const [platform, setting, oks, reported] of [
    ['win32', 'account', [true, true], true], ['win32', 'account', [false, true], false],
    ['win32', 'account', [true, false], false], ['win32', 'off', [true], false], ['linux', 'account', [true], false],
  ]) {
    cfg.save(dir, { enabled: true, isolation: setting, name: node, concurrency: 1, executors, projects: [] });
    let calls = 0;
    const worker = agent({ dir, hostPlatform: platform, inspect: () => checks,
      inspectIsolation: () => ({ items: oks.map(ok => ({ ok })) }), post: async (route, body) => {
        if (route === 'poll') return { cancel: [], apply: [], jobs: [] };
        calls++; assert.equal(Object.hasOwn(body, 'sandboxed'), reported);
        assert.equal(body.requiresApproval, true); assert.equal(body.executors.length, 4);
        return control.handle(node, '/node/hello', body);
      } });
    try { await worker.step(); } finally { worker.stop(); }
    assert.equal(calls, 1);
    const row = control.list().find(n => n.name === node);
    assert.equal(row.sandboxed, reported ? 'account' : undefined);
    if (platform === 'win32') assert.ok(proto.dispatchError({ why: '外部文字' }, row));
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'nodes/pc.json')));
    assert.equal(Object.hasOwn(saved, 'sandboxed'), reported);
  }
});
test('本机页面只采用当前进程对当前配置的体检，重新检测立即失效', t => {
  const dir = temp(t), config = { ...cfg.defaults(), enabled: true, isolation: 'account' };
  cfg.save(dir, config);
  const change = { phase: 'ready' };
  write(dir, 'runner-change.json', JSON.stringify(change));
  const good = { items: [{ label: '身份', ok: true }] }, bad = { items: [{ label: '身份', ok: false, reason: '账户已停用' }] };
  const version = JSON.stringify([change, config.executors]);
  write(dir, 'runner-health.json', JSON.stringify({ ...good, version }));
  const { status } = require('../../local/win-box/maintenance.js').maintenance(dir, () => config);
  const passes = account.passed;
  t.mock.method(account, 'passed', (c, h) => passes(c, h, 'win32'));
  const node = { pid: 42, revision: cfg.revision(dir), health: bad };
  assert.equal(status(config, node, 42).sandboxed, undefined);
  assert.deepEqual(status(config, node, 42).health, bad);
  node.health = good;
  assert.equal(status(config, node, 42).sandboxed, 'account');
  assert.equal(status(config, node, 43).sandboxed, undefined);
  const stopped = status(config, node, null);
  assert.equal(stopped.sandboxed, undefined);
  assert.equal(stopped.health, null);
  assert.equal(stopped.checking, true);
  write(dir, 'node-check', '1');
  const pending = status(config, node, 42);
  assert.equal(pending.sandboxed, undefined);
  assert.equal(pending.health, null); assert.equal(pending.checking, true);
});
test('体检失败的已批准单按原执行路径完成', async t => {
  const a = fixture(t);
  cfg.save(a.dir, { ...a.config, isolation: 'account' });
  write(a.dir, 'runner-change.json', '{"phase":"ready"}');
  a.scenario({ read: true });
  const signer = require('../../local/window-sign.js').windowSigner(a.dir);
  const spec = { ...a.spec, mode: 'read', verify: '' };
  spec.approval = signer.sign({ action: 'node-approve', id: spec.id, specHash: proto.specHash(spec) });
  let result;
  const worker = agent({ dir: a.dir, hostPlatform: 'win32', publicKey: signer.publicKey,
    inspect: () => ({ codex: { installed: true, loggedIn: true } }),
    inspectIsolation: () => ({ items: [{ label: '账户', ok: false }] }), post: async (route, body) => {
      if (route === 'hello') { assert.ok(!Object.hasOwn(body, 'sandboxed')); return { leaseMs: 60000 }; }
      if (route === 'poll') return { jobs: [spec], cancel: [], apply: [] };
      if (route === 'result') result = body;
      return {};
    } });
  t.after(() => worker.stop());
  await worker.step();
  const deadline = Date.now() + 60000;
  while (worker.running().length && Date.now() < deadline) await new Promise(r => setTimeout(r, 20));
  assert.equal(result?.status, 'ok', result?.error);
  assert.equal(result.answer, '执行完成');
});
test('副本和验收共用助手，成功、失败及取消均清理；凭据不会进入事件或二进制补丁', async t => {
  const a = fixture(t), calls = [], granted = [];
  const homeFile = path.join(a.dir, 'claude-node/.credentials.json');
  write(a.dir, 'claude-node/.credentials.json', '{"accessToken":"fixture-before"}');
  const stub = (name, fn) => { const old = account[name]; account[name] = fn; t.after(() => { account[name] = old; }); };
  stub('grant', async dir => { granted.push(dir); });
  let cleared = 0;
  stub('clearVault', async dir => { assert.equal(dir, a.dir); cleared++; });
  // 只替换跨账户启动，真实执行器、Git 副本、验收、输出过滤及清理全部走原入口。
  const shim = path.join(a.temp, 'box.js');
  fs.writeFileSync(shim, `const [cwd,vars,raw,bin,...args]=process.argv.slice(2);process.chdir(cwd);Object.assign(process.env,JSON.parse(vars));
    if(bin===process.execPath){process.argv=[bin,...args];require(args[0])}
    else{const p=require('child_process').spawn(bin,args,{stdio:'inherit',windowsVerbatimArguments:raw==='true'});p.on('exit',c=>process.exitCode=c??1)}`);
  stub('boxed', (dir, cwd, vars, bin, args, raw) => {
    if (bin === process.execPath && args[0] === '-e') {
      assert.equal(args.at(-1), path.join(a.dir, 'work/unit-1.runner-job/home/claude/.credentials.json'));
      return [bin, args];
    }
    calls.push({ cwd, vars, bin, args });
    assert.ok(fs.statSync(path.join(cwd, '.git')).isDirectory());
    return [process.execPath, [shim, cwd, JSON.stringify(vars), String(raw), bin, ...args]];
  });
  const extra = 'echo red-ok';
  a.project.verify.push(extra);
  write(a.root, '.vpsc/redlines.json', JSON.stringify({ version: 1, rules: [{ id: 'rule', title: '检查产物', paths: ['output.txt'], verify: [extra] }] }));
  a.spec.redSha256 = require('../redlines.js').load(a.root).sha256;
  a.spec.executor = 'claude'; a.spec.retries = 0;
  const executor = a.config.executors.claude.bin;
  fs.writeFileSync(executor, `const fs=require('fs'),p=require('path'),kind=JSON.parse(fs.readFileSync('scenario.json')).kind;
    const file=p.join(process.env.CLAUDE_CONFIG_DIR,'.credentials.json');
    const original=JSON.parse(fs.readFileSync(file)).accessToken;
    if(kind==='binary')fs.writeFileSync('leak.bin',Buffer.concat([Buffer.alloc(4),Buffer.from(original)]));
    if(kind==='failure'){process.stderr.write(original);process.exit(1)}
    if(kind==='rotate'){fs.writeFileSync(file,JSON.stringify({accessToken:'fixture-after'}))}
    fs.writeFileSync('output.txt','完成\\r\\n');
    fs.writeFileSync('结果 [1].txt','新增');
    fs.writeFileSync('bank/tasks/一/答案/新.txt','copied-material');
    fs.writeSync(1,JSON.stringify({type:'result',result:kind==='rotate'?'fixture-after':'完成'})+'\\n');`);
  // 用 PID 无关的信号在执行器启动之前取消。
  for (const kind of ['ok','failure','binary','rotate','cancel']) {
    a.scenario({ kind });
    cleared = 0;
    const events = [], controller = new AbortController();
    const result = await runJob({ ...a, accountMode: true, signal: controller.signal,
      emit(e) { events.push(e); if (kind === 'cancel' && e.status === 'running') controller.abort(); } });
    assert.equal(result.status, kind === 'ok' ? 'ok' : kind === 'cancel' ? 'cancelled' : 'failed', JSON.stringify(result));
    const output = JSON.stringify({ result, events, calls }) + Buffer.from(result.patch || '', 'base64').toString();
    assert.doesNotMatch(output, /fixture-before|fixture-after/);
    assert.deepEqual(fs.readdirSync(path.join(a.dir, 'work')), []);
    // 新账户凭据库：开跑前清一次，收尾（成功、失败、取消）再清一次。
    assert.equal(cleared, 2, kind);
    if (kind === 'ok') {
      assert.equal(result.verifies[0].code, 0);
      assert.deepEqual(result.files.map(f => f.path), ['output.txt', '结果 [1].txt']);
      assert.doesNotMatch(Buffer.from(result.patch, 'base64').toString(), /copied-material/);
      assert.equal(calls.length, 4);
      assert.equal(result.redResults[0].code, 0);
      for (const call of calls.slice(2)) assert.deepEqual(call.vars, calls[1].vars);
      assert.deepEqual(new Set(granted), new Set([calls[1].vars.HOME, calls[1].cwd, calls[0].cwd]));
      assert.equal(path.dirname(calls[0].cwd), path.join(a.dir, 'work', 'unit-1.runner-job'));
    }
  }
  assert.equal(JSON.parse(fs.readFileSync(homeFile)).accessToken, 'fixture-after');
  write(a.dir, 'work/orphan-2.runner-home/codex/auth.json', 'fixture');
  write(a.dir, 'work/orphan-2/session.json', 'fixture');
  write(a.dir, 'work/orphan-2.gitmeta/index', 'fixture');
  await sweep(a.dir); assert.deepEqual(fs.readdirSync(path.join(a.dir, 'work')), []);
});

test('隔离单清扫不依赖家目录存在，保留同龄的普通副本', async t => {
  const dir = temp(t);
  write(dir, 'work/interrupted-1.runner-job/copy/session.json', 'fixture');
  write(dir, 'work/interrupted-1.runner-job/copy.gitmeta/index', 'fixture');
  write(dir, 'work/ordinary-1/readme', 'fixture');
  await sweep(dir);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'work')), ['ordinary-1']);
});

test('三个窗口按生效状态展示风险及逐项体检原因', () => {
  const els = new Map();
  const $ = key => { if (!els.has(key)) els.set(key, { addEventListener() {}, closest: () => ({}), options: [] }); return els.get(key); };
  const ctx = vm.createContext({ $, Element: class {}, ACTS: {}, store: { get: (_, x) => x }, document: { addEventListener() {} },
    esc: x => String(x ?? '').replaceAll('<', '&lt;'), fmtDay: String, setTimeout() {}, setInterval() {} });
  const run = s => vm.runInContext(s, ctx);
  for (const file of ['flow', 'local-node']) run(fs.readFileSync(require.resolve('../../local/public/' + file + '.js'), 'utf8'));
  run("FL.nodes=[{name:'pc',platform:'win32',sandboxed:'account',projects:[],executors:[],requiresApproval:true}];renderNodes()");
  const risk = run('accountNodeRisk');
  assert.ok($('#fl-nodes').innerHTML.includes(risk)); assert.match($('#fl-nodes').innerHTML, /隔离：低权限账户/);
  assert.ok(run("nodeStartHtml({start:{prompt:'工作'},status:'awaiting-start',nodePlatform:'win32',nodeSandboxed:'account'})").includes(risk));
  run("nodeSettings({platform:'win32',config:{isolation:'account',projects:[],executors:{codex:{},claude:{},agy:{},opencode:{}}},checks:{},logs:[],running:[],isolation:{sandboxed:'account'}})");
  assert.ok($('#local-node').innerHTML.includes(risk));
  assert.match(run("isolationDetails({health:{items:[{label:'盘根',ok:false,reason:'缺少拒绝'}]}})"), /✗ 盘根 · 缺少拒绝/);
  assert.match(risk, /反重力例外/);
  assert.equal(run("toolLabel('codex','account')"), 'Codex');
  assert.match(run("toolLabel('agy','account')"), /不进隔离，以你本人身份运行/);
  assert.match(run("toolLabel('agy')"), /无运行隔离/); // N2 ④-5 说人话：沙箱 → 运行隔离
});
test('反重力不进隔离：节点开着隔离也按本人身份跑，其余三家照常隔离', () => {
  assert.deepEqual([...account.UNBOXED], ['agy']);
  const src = fs.readFileSync(require.resolve('../../local/node-agent.js'), 'utf8');
  assert.match(src, /runJob\(\{[^}]*accountMode: !linux && isolated\(\) && !account\.UNBOXED\.has\(s\.executor\)/);
  // 不进隔离只是本人身份运行，外部来源的单 Windows 节点照样拒收
  assert.match(fs.readFileSync(require.resolve('../../local/node-approval.js'), 'utf8'), /platform === 'win32' && spec\.taint === true\) refuse/);
});

test('设置页忽略保存前发出的迟到体检回复，点击检测后重新取状态', async () => {
  const els = new Map(), timers = new Map(), pending = [];
  let sequence = 0;
  const $ = id => {
    if (!els.has(id)) els.set(id, { contains: () => true });
    return els.get(id);
  };
  const ctx = vm.createContext({ $, ACTS: {}, esc: String, windowsNodeRisk: '普通', accountNodeRisk: '低权限',
    setTimeout(fn) { timers.set(++sequence, fn); return sequence; },
    clearTimeout(id) { timers.delete(id); },
    api(url, options) {
      if (options.method === 'POST') return { installed: true, loggedIn: true };
      return new Promise(resolve => pending.push(resolve));
    } });
  vm.runInContext(fs.readFileSync(require.resolve('../../local/public/local-node.js'), 'utf8'), ctx);
  vm.runInContext('pollIsolation({ checking: true })', ctx);
  const older = timers.get(1)();
  await ctx.ACTS['local-node-check']({ dataset: { id: 'codex' } });
  const newer = timers.get(2)();
  pending[1]({ isolation: { message: '当前配置体检失败' } });
  await newer;
  pending[0]({ isolation: { message: '旧配置', sandboxed: 'account' } });
  await older;
  assert.equal($('#node-isolation-risk').textContent, '普通');
  assert.match($('#node-isolation-status').innerHTML, /当前配置体检失败/);
});

test('Windows 账户助手把 OpenCode 合并配置放进子进程的 --env', async t => {
  const key = 'OPENCODE_CONFIG_CONTENT', before = process.env[key];
  process.env[key] = '{"permission":{"edit":"ask","external_directory":"allow"}}';
  t.after(() => { if (before === undefined) delete process.env[key]; else process.env[key] = before; });
  const a = fixture(t), boxed = account.boxed;
  t.mock.method(account,'boxed',(dir,cwd,vars,bin,args) => {
    const [,argv] = boxed(dir,cwd,vars,bin,args);
    const entry = argv.find(v => v.startsWith(key+'='));
    assert.ok(entry);
    assert.equal(argv[argv.indexOf(entry)-1],'--env');
    assert.deepEqual(JSON.parse(entry.slice(key.length+1)),{permission:{edit:'ask',external_directory:'deny'}});
    return [process.execPath,['-e', 'require("fs").writeSync(1,JSON.stringify({type:"text",part:{type:"text",text:"完成"}}))']];
  });
  await require('../../local/node-executor.js').execute({spec:{...a.spec,executor:'opencode',mode:'read'}, project:a.project,
    cwd:a.root,dir:a.dir,config:a.config,prompt:'只读',state:{executor:'opencode'},emit:()=>{},box:{dir:a.dir,vars:{}}});
});
