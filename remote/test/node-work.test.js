'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { fixture, write } = require('./helpers/home-node.js');
const { runJob, sweep, digest, verifyProject } = require('../../local/node-work.js');
const { applyJob, remember } = require('../../local/node-apply.js');
const { probe } = require('../../local/node-executor.js');

test('四个执行者运行写单和只读单，Claude 配置隔离，OpenCode 与已打开的会话库共存', async t => {
  const a = fixture(t);
  const home = path.join(a.temp,'profile');
  write(home,'.claude/settings.json','{}');
  const personal = path.join(home,'.claude/settings.json'), before = fs.statSync(personal).mtimeMs;
  t.mock.method(require('os'),'homedir',() => home);
  for (const executor of a.project.executors) {
    for (const read of [true,false]) {
      a.scenario({ read, claudeDir: path.join(a.dir, 'claude-node') }); const events = [];
      const result = await runJob({ ...a, spec: { ...a.spec, executor, mode: read ? 'read' : 'write' }, emit: e => events.push(e) });
      assert.equal(result.status,'ok',result.error);
      assert.equal(result.answer,'执行完成');
      assert.equal(result.files.length, read ? 0 : 1);
      if (executor !== 'agy') {
        assert.equal(result.sid, 'session-1'); assert.equal(result.tok.in,10);
        assert.ok(events.some(e => e.kind === 'sid'));
      }
      assert.ok(events.some(e => e.kind === 'answer'));
    }
  }
  // 11-30 实测：反重力想跑命令被拒时什么也不输出、退出码 0，写单要判失败而不是「没有改动」
  a.scenario({ silent: true });
  assert.match((await runJob({ ...a, spec: { ...a.spec, executor: 'agy', mode: 'write' } })).error, /反重力没有给出回复/);
  assert.equal(fs.statSync(personal).mtimeMs, before);
  assert.deepEqual(await probe('codex', path.join(a.dir,'missing'), a.dir), { installed:false, loggedIn:false });
  assert.deepEqual(await probe('claude',a.config.executors.claude.bin,a.dir), { installed:true, loggedIn:true });
  const store = path.join(home,'.local/share/opencode'); fs.mkdirSync(store,{recursive:true});
  write(store,'auth.json',JSON.stringify({ deepseek:{type:'api',key:'test'} }));
  const openStore = path.join(store, 'opencode.db');
  const fd = fs.openSync(openStore, 'w+');
  try {
    fs.writeSync(fd, 'desktop\n');
    assert.ok((await probe('opencode',a.config.executors.opencode.bin,a.dir,home)).loggedIn);
    a.scenario({ read: true, openStore });
    assert.equal((await runJob({...a,spec:{...a.spec,mode:'read',executor:'opencode'}})).status,'ok');
    assert.equal(fs.readFileSync(openStore, 'utf8'), 'desktop\nsession-1\n');
  } finally { fs.closeSync(fd); }
  fs.unlinkSync(path.join(store,'auth.json'));
  assert.equal((await probe('opencode',a.config.executors.opencode.bin,a.dir,home)).loggedIn,false);
  const agyFile = '.gemini/antigravity-cli/antigravity-oauth-token';
  for (const [record, ok] of [[{}, false], [{ token: {} }, false], [{ token: { access_token: 'fixture' } }, true]]) {
    write(home, agyFile, JSON.stringify(record));
    assert.equal((await probe('agy', a.config.executors.agy.bin, a.dir, home)).loggedIn, ok);
  }
});
test('按字节复制、carry、验收修复、重命名和二进制补丁，合入保留其他暂存', async t => {
  const a = fixture(t); a.scenario({ retry:true, inspect:true, carry:true });
  const bytes = Buffer.from('diff --git a/carry.txt b/carry.txt\nnew file mode 100644\n--- /dev/null\n+++ b/carry.txt\n@@ -0,0 +1 @@\n+上一轮\n');
  a.spec.carry = { patch: bytes.toString('base64'), sha256: digest(bytes) };
  const events = [];
  const result = await runJob({ ...a, emit: e => events.push(e) }); assert.equal(result.status,'ok',result.error);
  assert.deepEqual(events.filter(e => e.status === 'running').map(e => e.round), [1, 2]);
  assert.deepEqual(result.verifies.map(v => v.code),[1,0]); assert.equal(result.rounds,2);
  assert.deepEqual(result.files.find(f => f.st === 'R'),{ st:'R',path:'中文名.txt',from:'原名.txt',add:0,del:0,bin:false });
  assert.ok(result.files.find(f => f.path === '二进制.bin').bin);
  assert.ok(!result.files.some(f => f.path.startsWith('bank/') || f.path === '未跟踪'));
  assert.deepEqual(fs.readdirSync(path.join(a.dir,'work')),[]);
  remember(a.dir,a.spec,a.project,result);
  const apply = { ...a.spec, ...result, project:'demo', commitMsg:'合入测试改动' };
  write(a.root,'其他','先暂存'); a.git('add','其他');
  const done = await applyJob(a.dir,apply,a.config);
  assert.ok(done.ok,done.error); assert.equal(a.git('log','-1','--format=%s'),'合入测试改动');
  assert.deepEqual(fs.readFileSync(path.join(a.root,'二进制.bin')),Buffer.from([0,255,0,12]));
  assert.equal(fs.readFileSync(path.join(a.root,'中文名.txt'),'utf8'),'字节原样\r\n');
  assert.equal(a.git('diff','--cached','--name-only','--','其他').length > 0,true);
  assert.deepEqual(await applyJob(a.dir,apply,a.config),done);
  for (const carry of [{...a.spec.carry,sha256:'a'.repeat(64)}, {patch:'YQ==',sha256:digest('a')}]) {
    const bad = await runJob({...a,spec:{...a.spec,carry}}); assert.ok(bad.carryFailed); assert.equal(bad.rounds,0);
  }
});
test('本地冲突、check 失败、哈希不符、钩子失败只撤回本单暂存', async t => {
  const a = fixture(t);
  write(a.root,'output.txt','原来\n'); a.git('add','output.txt'); a.git('commit','-qm','原来');
  const r = await runJob(a); assert.equal(r.status,'ok',r.error);
  const s = { v:1,id:a.spec.id,attempt:1,project:'demo',sha256:r.sha256,patch:r.patch,commitMsg:'本机合入' };
  remember(a.dir,a.spec,a.project,r);
  const apply = value => applyJob(a.dir,value || s,a.config);
  assert.match((await apply({...s,sha256:'0'.repeat(64)})).error,/sha256/);
  write(a.root,'output.txt','本机编辑'); assert.match((await apply()).error,/没提交的改动：output.txt/);
  a.git('add','output.txt'); a.git('commit','-qm','他人改动');
  assert.ok((await apply()).conflict);
  a.git('revert','--no-edit','HEAD');
  write(a.root,'.git/hooks/pre-commit','#!/bin/sh\nexit 1\n'); fs.chmodSync(path.join(a.root,'.git/hooks/pre-commit'),0o755);
  const failed = await apply(); assert.match(failed.error,/已撤回本单改动/);
  assert.equal(a.git('diff','--cached','--name-only'),'');
  // 11-30 实测：工作区也要退回，去掉钩子后重试能直接合入，不被自己留下的改动挡住
  assert.equal(a.git('status','--porcelain','--untracked-files=all','--','output.txt'),'');
  fs.rmSync(path.join(a.root,'.git/hooks/pre-commit'));
  assert.equal((await apply()).ok,true);
});
test('执行超时和主动取消结束任务，清扫只处理超过七天的副本', async t => {
  const a = fixture(t); a.scenario({timeout:true});
  for (const cancel of [true,false]) {
    const ctrl = new AbortController();
    const p = runJob({...a,spec:{...a.spec,timeouts:{runMs:cancel ? 10000 : 150,verifyMs:10000}},signal:ctrl.signal,
      emit: e => { if (cancel && e.status === 'running') setTimeout(() => ctrl.abort(),150); }});
    assert.equal((await p).status,'cancelled'); assert.deepEqual(fs.readdirSync(path.join(a.dir,'work')),[]);
  }
  for (const name of ['old-1','new-2','unrelated']) fs.mkdirSync(path.join(a.dir,'work',name));
  for (const name of ['old-1','unrelated']) fs.utimesSync(path.join(a.dir,'work',name),new Date(0),new Date(0));
  await sweep(a.dir); assert.deepEqual(fs.readdirSync(path.join(a.dir,'work')).sort(),['new-2','unrelated']);
});
test('Claude 写单只放行项目验收原文和只读 Git 查询，权限钩子同步拒绝其他命令', async t => {
  const a = fixture(t), { argsFor, run } = require('../../local/node-executor.js');
  const args = argsFor({...a.spec, executor:'claude'},a.project,a.root,'检查');
  const settings = JSON.parse(args[args.indexOf('--settings')+1]);
  const hook = settings.hooks.PreToolUse[0].hooks[0];
  assert.equal(args[args.indexOf('--tools')+1],'Read,Edit,Write,Glob,Grep,Bash');
  for (const [cmd,code] of [['git status --short',0],['git diff --stat',0],['node check.js',0],['node check.js ',2],['mkdir other',2],['git diff --output=out',2],['git status && echo extra',2]]) {
    const r = await run(hook.command,hook.args,{input:JSON.stringify({tool_name:'Bash',cwd:a.root,tool_input:{command:cmd}})});
    assert.equal(r.code,code,cmd);
  }
});
test('项目索引按属性存 LF、实际工作区为 CRLF 时，按原始字节合入', async t => {
  const a = fixture(t);
  write(a.root,'.gitattributes','*.txt text eol=crlf\n'); write(a.root,'output.txt','旧内容\r\n');
  a.git('add','.gitattributes','output.txt'); a.git('commit','-qm','文本按属性归一化');
  assert.equal(a.git('ls-files','--eol','output.txt').includes('i/lf'),true);
  const result = await runJob(a); assert.equal(result.status,'ok',result.error); remember(a.dir,a.spec,a.project,result);
  const reply = await applyJob(a.dir,{...a.spec,sha256:result.sha256,patch:result.patch,commitMsg:'修改中文文本'},a.config);
  assert.ok(reply.ok,reply.error);
  assert.equal(fs.readFileSync(path.join(a.root,'output.txt'),'utf8'),'完成\r\n');
  assert.equal(a.git('status','--porcelain','--','output.txt'),'');
});

test('没提交的新文件默认不进副本，开了也有上限并点名大目录', async t => {
  const a = fixture(t);
  a.scenario({ read: true, absent: '未跟踪' }); a.git('add', 'scenario.json');
  const project = { ...a.project, copyUntracked: false };
  const read = { ...a, project, config: { ...a.config, projects: [project] }, spec: { ...a.spec, mode: 'read' } };
  const r = await runJob(read); assert.equal(r.status, 'ok', r.error);
  for (let i = 0; i < 2001; i++) write(a.root, 'out/many/f' + i + '.txt', 'x');
  const big = await runJob({ ...a, spec: { ...a.spec, mode: 'read' } });
  assert.match(big.error, /没提交的新文件太多（2002 个.*out\/many（2001 个）/);
  // 关掉以后同一个仓库照常能跑
  assert.equal((await runJob(read)).status, 'ok');
});
test('新文件路径被未跟踪目录占用时列出冲突，补丁只能合入本机记录的项目', async t => {
  const a = fixture(t);
  const result = await runJob(a);
  assert.equal(result.status, 'ok', result.error);
  remember(a.dir, a.spec, a.project, result);
  const s = { ...a.spec, patch: result.patch, sha256: result.sha256, commitMsg: '添加文件' };
  const config = { ...a.config, projects: [a.project, { ...a.project, id: 'other' }] };
  assert.match((await applyJob(a.dir, { ...s, project: 'other' }, config)).error, /本机记录/);
  write(a.root, 'output.txt/本机文件', '保留');
  const conflict = await applyJob(a.dir, s, config);
  assert.equal(conflict.conflict, true);
  assert.match(conflict.error, /没提交的改动：output\.txt\/本机文件/);
  assert.equal(fs.readFileSync(path.join(a.root, 'output.txt/本机文件'), 'utf8'), '保留');
});

test('新初始化的仓库钩子拒绝首次提交时也撤回暂存', async t => {
  const a = fixture(t), root = path.join(a.temp, 'empty');
  fs.mkdirSync(root);
  const g = (...args) => require('child_process').execFileSync('git', args,
    { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  g('init', '-q'); g('config', 'user.name', 'test'); g('config', 'user.email', 'test@localhost');
  const project = { ...a.project, path: root };
  write(root, 'scenario.json', '{}');
  const spec = { ...a.spec, verify: '' };
  const result = await runJob({ ...a, project, spec });
  assert.equal(result.status, 'ok', result.error);
  remember(a.dir, spec, project, result);
  write(root, '.git/hooks/pre-commit', '#!/bin/sh\nexit 1\n');
  fs.chmodSync(path.join(root, '.git/hooks/pre-commit'), 0o755);
  const reply = await applyJob(a.dir, { ...spec, sha256: result.sha256, patch: result.patch, commitMsg: '首次提交' },
    { ...a.config, projects: [project] });
  assert.match(reply.error, /已撤回/);
  assert.equal(g('ls-files'), '');
});

test('本机 git 没设提交人时用「回环」身份提交，设了的照用用户自己的，不改用户配置', async t => {
  const a = fixture(t);
  // 全局配置指到空的临时目录，不受跑测试这台机器的 ~/.gitconfig 影响（cleanEnv 会去掉 GIT_* 变量，只能换 HOME）
  const home = path.join(a.temp, 'home'); fs.mkdirSync(home);
  const saved = {};
  for (const k of ['HOME', 'USERPROFILE', 'XDG_CONFIG_HOME']) { saved[k] = process.env[k]; process.env[k] = home; }
  t.after(() => { for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v; });
  for (const [name, want] of [['', '回环 <loop@localhost>'], ['张三', '张三 <loop@localhost>']]) {
    const root = path.join(a.temp, 'noident-' + (name ? 'name' : 'none'));
    fs.mkdirSync(root);
    const g = (...args) => require('child_process').execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    g('init', '-q');
    if (name) g('config', 'user.name', name);
    const project = { ...a.project, path: root };
    write(root, 'scenario.json', '{}');
    const spec = { ...a.spec, id: a.spec.id + (name ? 'n' : 'x'), verify: '' };
    const result = await runJob({ ...a, project, spec });
    assert.equal(result.status, 'ok', result.error);
    remember(a.dir, spec, project, result);
    const reply = await applyJob(a.dir, { ...spec, sha256: result.sha256, patch: result.patch, commitMsg: '没设提交人也能合' },
      { ...a.config, projects: [project] });
    assert.ok(reply.ok, reply.error);
    assert.equal(g('log', '-1', '--format=%an <%ae>|%cn <%ce>').trim(), want + '|' + want);
    assert.throws(() => g('config', '--get', 'user.email'), '没往用户的 git 配置里写');
  }
});

test('copyIgnored 原件即使已被强制跟踪，仍可在副本使用且不会进入补丁', async t => {
  const a = fixture(t);
  a.git('add', '-f', 'bank/tasks/一/答案/例.txt');
  a.git('commit', '-qm', '跟踪已有材料');
  a.scenario({ inspect: true });
  const result = await runJob(a);
  assert.equal(result.status, 'ok', result.error);
  assert.ok(!result.files.some(f => f.path.startsWith('bank/')));
  assert.ok(!Buffer.from(result.patch, 'base64').includes(Buffer.from('bank/tasks/')));
  assert.equal(fs.readFileSync(path.join(a.root, 'bank/tasks/一/答案/例.txt'), 'utf8'), '原件');
});

test('远程节点碰到锁在运行验收前给反馈并重跑', async t => {
  const a = fixture(t);
  write(a.root, 'output.txt', '原样'); a.git('add', 'output.txt'); a.git('commit', '-qm', '锁定');
  const r = await runJob({ ...a, spec: { ...a.spec, retries: 1, lock: ['output.txt'] } });
  assert.equal(r.status, 'ok', r.error); assert.equal(r.rounds, 2);
  assert.equal(r.verifies.length, 2);
  for (const v of r.verifies) { assert.deepEqual(v.base,{code:1,n:0}); assert.equal(v.code, 1); assert.match(v.out, /不许改验收文件 output.txt/); }
});

test('节点起点在执行者开工前验收，兄弟单复用；锁定用例从仓库根单跑，起点产生的文件隔离', async t => {
  const a = fixture(t);
  write(a.root, 'checks/case.test.js', "require('node:assert').fail('锁定用例失败')");
  write(a.root, 'checks/空 格.test.mjs', "import assert from 'node:assert'; import fs from 'node:fs'; assert.ok(fs.existsSync('src/output.txt'))");
  write(a.root, 'src/scenario.json', '{}');
  write(a.root, 'src/check.js', `const fs = require('fs');
    const started = fs.existsSync('output.txt');
    if (!started) fs.writeFileSync('起点产物','x');
    const name = !started && fs.existsSync('carry.txt') ? '起点带错补丁' : '老问题';
    fs.writeSync(1,'TAP version 13\\nnot ok 1 - ' + name + '\\n1..1'); process.exitCode=1`);
  a.git('add','checks','src'); a.git('commit','-qm','起点验收用例');
  const bytes = Buffer.from('diff --git a/src/carry.txt b/src/carry.txt\nnew file mode 100644\n--- /dev/null\n+++ b/src/carry.txt\n@@ -0,0 +1 @@\n+上轮改动\n');
  const carry = {patch:bytes.toString('base64'),sha256:digest(bytes)};
  const run = (id,lock) => runJob({...a,spec:{...a.spec,id,lock,subdir:'src',carry,retries:0}});
  const first = await run('first',[]), second = await run('second',[]);
  assert.equal(first.status,'ok',first.error); assert.deepEqual(first.verifyBase.fails,['老问题']);
  assert.deepEqual(second.verifyBase,first.verifyBase); assert.equal(first.verifies[0].code,0);
  assert.ok(!first.files.some(f => f.path==='src/起点产物'));
  const passing = await run('passing',['checks/空 格.test.mjs']);
  assert.equal(passing.verifies[0].code,0,passing.verifies[0].out);
  const locked = await run('locked',['checks/case.test.js']);
  assert.deepEqual(locked.verifyBase.fails,['老问题']);
  assert.equal(locked.verifies[0].code,1); assert.doesNotMatch(locked.verifies[0].out,/老问题/);
});
test('起点验收副本能复制只读依赖及子项，保留各层权限，收尾只清理副本', async t => {
  const a = fixture(t);
  a.project.copyDeps = true;
  const folders = ['node_modules/readonly', 'node_modules/readonly/inner'];
  const modes = root => folders.map(name => fs.statSync(path.join(root, name)).mode & 0o777);
  const file = folders[1] + '/data', checked = [];
  let work, scratch;
  write(a.root, file, '原样');
  try {
    fs.chmodSync(path.join(a.root, folders[1]), 0o555);
    fs.chmodSync(path.join(a.root, folders[0]), 0o500);
    const expected = modes(a.root);
    const r = await runJob({ ...a, onPreview(copy) { work = copy.work; }, verifyRun: async (cmd, args, { cwd }) => {
      if (cwd !== work) scratch = cwd;
      checked.push([cwd === work, fs.readFileSync(path.join(cwd, file), 'utf8'), modes(cwd)]);
      return { code: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
    } });
    assert.equal(r.status, 'ok', r.error);
    assert.deepEqual(checked, [[false, '原样', expected], [true, '原样', expected]]);
    assert.deepEqual(fs.readdirSync(path.join(a.dir, 'work')), []);

    // 失败后移进 kept/ 的工作副本也要能按原期限清扫。
    const kept = path.join(a.dir, 'kept');
    const fail = await runJob({ ...a, spec: { ...a.spec, id: 'readonly-fail', verify: '' },
      execute: async () => { throw Error('执行者中途出错'); } });
    assert.equal(fail.status, 'failed');
    assert.equal(fs.readdirSync(kept).length, 1);
    await sweep(a.dir, Date.now() + 25 * 3600000);
    assert.deepEqual(fs.readdirSync(kept), []);
    assert.deepEqual(modes(a.root), expected);
  } finally {
    for (const root of [a.root, work, scratch].filter(Boolean)) for (const name of folders) {
      const dir = path.join(root, name);
      if (fs.existsSync(dir)) fs.chmodSync(dir, 0o700);
    }
  }
});

test('清理只读依赖时不跟随验收命令替换的上级目录链接', async t => {
  const a = fixture(t);
  a.project.copyDeps = true;
  const deps = path.join(a.root, 'node_modules'), pkg = path.join(deps, 'pkg');
  fs.mkdirSync(deps);
  fs.mkdirSync(pkg, { mode: 0o555 });
  const before = fs.statSync(pkg).mode;
  const request = { project: a.project.id, subdir: '', verify: a.spec.verify };
  const r = await verifyProject({ ...a, request, launch: async (cmd, args, { cwd }) => {
    const copy = path.join(cwd, 'node_modules');
    fs.renameSync(copy, path.join(a.temp, 'moved'));
    fs.symlinkSync(deps, copy, process.platform === 'win32' ? 'junction' : 'dir');
    return { code: 0 };
  } });
  assert.equal(r.code, 0);
  assert.equal(fs.statSync(pkg).mode, before);
  assert.deepEqual(fs.readdirSync(path.join(a.dir, 'work')), []);
});

test('节点起点超时记环境问题，不开执行者轮次', async t => {
  const a = fixture(t);
  write(a.root,'check.js','setTimeout(() => {}, 60000)');
  const r = await runJob({...a,spec:{...a.spec,timeouts:{runMs:10000,verifyMs:100}}});
  assert.equal(r.rounds,0); assert.equal(r.status,'failed'); assert.match(r.error,/起点验收超时/);
});

test('自动起点验收只给三分钟，超时继续开工，轮末沿用原时限和退出码', async t => {
  const a = fixture(t), events = [], calls = [];
  const spec = { ...a.spec, verify: 'npm test', verifySource: 'auto', retries: 0, timeouts: { runMs: 15000, verifyMs: 600000 } };
  const r = await runJob({ ...a, spec, emit: e => events.push(e), verifyRun: async (cmd, args, opts) => {
    calls.push(opts.timeout);
    if (calls.length === 1) throw Error('执行超时');
    return { code: 1, stdout: Buffer.from('新失败'), stderr: Buffer.alloc(0) };
  } });
  assert.deepEqual(calls, [180000, 600000], r.error);
  assert.equal(r.rounds, 1); assert.equal(r.verifyBase, undefined); assert.equal(r.verifyBaseSkipped, true);
  assert.equal(r.verifies[0].code, 1);
  assert.deepEqual(events.filter(e => e.verifyBase).map(e => e.verifyBase), ['running', 'skipped']);
  assert.ok(events.find(e => e.verifyBase === 'running').at > 0);
  assert.ok(events.some(e => e.text === '起点验收：npm test'));
  assert.ok(events.some(e => e.text === '起点验收超时，已跳过，以轮末验收为准'));
  // 同一条手写命令不缩短时限，刚才的超时也不能当成功缓存。
  const { verifySource, ...manual } = spec;
  const explicit = await runJob({ ...a, spec: { ...manual, id: 'manual' }, verifyRun: async (cmd, args, opts) => {
    calls.push(opts.timeout); throw Error('执行超时');
  } });
  assert.deepEqual(calls, [180000, 600000, 600000]);
  assert.equal(explicit.status, 'failed'); assert.equal(explicit.rounds, 0);
  assert.match(explicit.error, /起点验收超时/);
});

test('只读查看不做起点验收，自动略过依赖，已跟踪的文件照常复制', async t => {
  const a = fixture(t), events = [];
  const checksForInit = t.mock.method(require('../../local/node-config.js'), 'folderRoot');
  write(a.root, 'node_modules/未跟踪', '不带');
  write(a.root, 'node_modules/已跟踪', '保留');
  write(a.root, 'package.json', '{"dependencies":{"x":"1"}}');
  a.git('add', '-f', 'node_modules/已跟踪');
  a.scenario({ read: true, absent: 'node_modules/未跟踪' });
  let checks = 0, tracked;
  const r = await runJob({ ...a, spec: { ...a.spec, mode: 'read' }, emit: e => events.push(e),
    verifyRun: () => { checks++; throw Error('不应验收'); },
    execute: async opts => {
      assert.ok(fs.existsSync(path.join(opts.cwd, '.git', 'HEAD')), '仍能在只读副本里查询 Git');
      assert.equal(fs.existsSync(opts.cwd + '.gitmeta'), false, '只读单不用再备份一份补丁基线');
      tracked = fs.readFileSync(path.join(opts.cwd, 'node_modules', '已跟踪'), 'utf8');
      return require('../../local/node-executor.js').execute(opts);
    } });
  assert.equal(r.status, 'ok', r.error);
  assert.equal(checksForInit.mock.callCount(), 0, '普通仓库不必再次探测是否需要初始化');
  assert.equal(tracked, '保留'); assert.equal(checks, 0);
  assert.ok(!events.some(e => e.verifyBase)); assert.equal(r.verifyBaseMs, undefined);
});

test('核对仓库顶层与 HEAD 只起一次异步 Git，收到取消不再列项目文件', async t => {
  const a = fixture(t), ctrl = new AbortController(), commands = [];
  const { projectInfo } = require('../../local/node-config.js');
  assert.deepEqual(await projectInfo(a.root, a.dir), { root: a.root, head: a.git('rev-parse', 'HEAD') });
  await assert.rejects(projectInfo(a.dir, a.dir), /受保护/);
  await assert.rejects(projectInfo(path.join(a.root, 'bank'), a.dir), /仓库顶层/);
  const child = require('node:child_process').ChildProcess.prototype;
  const spawn = child.spawn;
  t.mock.method(child, 'spawn', function (opts) {
    const ok = spawn.call(this, opts);
    if (/^git(?:\.exe)?$/i.test(path.basename(opts.file))) {
      commands.push(opts.args);
      queueMicrotask(() => ctrl.abort());
    }
    return ok;
  });
  const r = await runJob({ ...a, signal: ctrl.signal });
  assert.equal(r.status, 'cancelled', r.error);
  assert.equal(commands.length, 1);
  assert.ok(commands[0].includes('--show-toplevel') && commands[0].includes('HEAD'));
  assert.equal(r.rounds, 0);
});

for (const phase of ['项目文件', '基线对象', '验收副本']) test('复制' + phase + '时取消会收完在途写入，不做验收也不启动执行者', async t => {
  const a = fixture(t), ctrl = new AbortController();
  let checking = false, started = false, writing = 0;
  const copy = fs.promises.copyFile;
  t.mock.method(fs.promises, 'copyFile', async (src, dest, mode) => {
    const match = phase === '项目文件' ? src.startsWith(a.root + path.sep)
      : phase === '基线对象' ? dest.includes('.gitmeta' + path.sep + 'objects' + path.sep)
        : dest.includes(path.sep + 'exam' + path.sep);
    if (!match) return copy(src, dest, mode);
    writing++;
    try {
      ctrl.abort();
      return await copy(src, dest, mode);
    } finally { writing--; }
  });
  const r = await runJob({ ...a, signal: ctrl.signal, verifyRun: () => { checking = true; }, execute: () => { started = true; } });
  assert.equal(ctrl.signal.aborted, true); assert.equal(r.status, 'cancelled', r.error);
  assert.equal(r.rounds, 0); assert.equal(writing, 0); assert.equal(checking, false); assert.equal(started, false);
});

test('中止起点验收会连同验收命令派生的进程一起停，不会当成自动超时开工', async t => {
  const a = fixture(t), ctrl = new AbortController(), events = [];
  const { run } = require('../../local/node-executor.js');
  let output = '', executor = false;
  // 孙进程继承验收命令的输出管道。若只停了父进程，管道会一直开着，并读到第二行。
  const grandchild = "const fs = require('fs'); fs.writeSync(1, 'ready\\n'); setTimeout(() => fs.writeSync(1, 'alive\\n'), 5000)";
  const parent = "require('child_process').spawn(process.execPath, ['-e', " + JSON.stringify(grandchild) + "], {stdio:'inherit'})";
  const r = await runJob({ ...a, spec: { ...a.spec, verifySource: 'auto' }, signal: ctrl.signal,
    emit: e => events.push(e), execute: () => { executor = true; },
    verifyRun: (cmd, args, opts) => run(process.execPath, ['-e', parent], {
      ...opts, rawCmd: false, onText: chunk => { output += chunk; if (output.includes('ready')) ctrl.abort(); },
    }),
  });
  assert.equal(output.trim(), 'ready', r.error); assert.equal(r.status, 'cancelled'); assert.equal(r.rounds, 0);
  assert.equal(executor, false); assert.ok(!events.some(e => e.verifyBase === 'skipped'));
});

test('刚拿到 PID 就中止，也会触发进程树清理', async () => {
  const ctrl = new AbortController();
  const { run } = require('../../local/node-executor.js');
  await assert.rejects(run(process.execPath, ['-e', 'setTimeout(() => {}, 3000)'],
    { signal: ctrl.signal, onSpawn: () => ctrl.abort() }), /已取消/);
});

test('验收输出超过收集上限，等进程退出再按退出码判', async () => {
  const {run} = require('../../local/node-executor.js');
  const r = await run(process.execPath, ['-e',"require('fs').writeSync(1,'x'.repeat(3000));process.exitCode=7"],
    {limit:100,truncate:true});
  assert.equal(r.code,7); assert.equal(r.truncated,true); assert.ok(r.stdout.length <= 100);
});

// ---- 存底不卡对话 A：自动存底关掉 Git 自动整理；存底前遍历异步、可中止、有超时 ----
function snapFolder(t, dirs, per) {
  const os = require('os');
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(process.env.VPSC_TEST_TMP || (process.platform === 'win32' ? os.homedir() : os.tmpdir()), 'snap-a-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
  const root = path.join(base, '文件夹'), state = path.join(base, 'state');
  fs.mkdirSync(state, { recursive: true });
  for (let d = 0; d < dirs; d++) {
    fs.mkdirSync(path.join(root, 'd' + d), { recursive: true });
    for (let i = 0; i < per; i++) fs.writeFileSync(path.join(root, 'd' + d, i + '.txt'), String(i));
  }
  return { root, state };
}

test('存底不卡对话 A：自动存底的提交带上关掉自动整理的参数，新仓库配置里写 gc.auto=0', async t => {
  const { ensureRepo, git } = require('../../local/node-work.js');
  const { root, state } = snapFolder(t, 2, 3);
  const calls = [];
  await ensureRepo({ path: root }, state, undefined, undefined, { run: (cwd, args, o) => { calls.push(args); return git(cwd, args, o); } });
  const commit = calls.find(a => a.includes('commit'));
  assert.deepEqual(commit.slice(0, 4), ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false']);
  assert.equal((await git(root, ['config', '--get', 'gc.auto'])).toString().trim(), '0');
  assert.equal((await git(root, ['config', '--get', 'maintenance.auto'])).toString().trim(), 'false');
  assert.equal((await git(root, ['ls-files'])).toString().trim().split('\n').length, 6);
});

test('存底不卡对话 A：scanFolder 遍历期间事件循环照常转（延迟 < 100 毫秒），数得对', async t => {
  const { scanFolder } = require('../../local/node-work.js');
  const { root } = snapFolder(t, 30, 100);
  let last = Date.now(), worst = 0;
  const timer = setInterval(() => { const now = Date.now(); worst = Math.max(worst, now - last - 10); last = now; }, 10);
  t.after(() => clearInterval(timer));
  const r = await scanFolder(root);
  clearInterval(timer);
  assert.equal(r.files, 3000);
  assert.equal(r.timedOut, false);
  assert.ok(worst < 100, '事件循环最长卡了 ' + worst + ' 毫秒');
});

test('存底不卡对话 A：存底前遍历中止后 200 毫秒内返回，不留半截 .git；别处带时限没数完的那一趟不算「文件太多」，存底时不设时限重数（J2）', async t => {
  const { ensureRepo, scanFolder } = require('../../local/node-work.js');
  const { root, state } = snapFolder(t, 40, 2);
  // 每读一个目录慢 20 毫秒，模拟 USB 机械盘：保证中止时还在遍历
  let reads = 0;
  const delay = ms => new Promise(r => setTimeout(r, ms));
  const LAG = 20;
  const opendir = fs.promises.opendir;
  t.mock.method(fs.promises, 'opendir', async (...a) => { reads++; await delay(LAG); return opendir(...a); });
  const ac = new AbortController();
  const p = ensureRepo({ path: root }, state, undefined, ac.signal);
  for (const end = Date.now() + 5000; reads < 3 && Date.now() < end;) await delay(5);
  const at = Date.now();
  ac.abort();
  await assert.rejects(p, { name: 'AbortError' });
  assert.ok(Date.now() - at < 200, '中止后 ' + (Date.now() - at) + ' 毫秒才返回');
  assert.ok(!fs.existsSync(path.join(root, '.git')), '不留半截 .git');
  const slow = await scanFolder(root, { deadline: Date.now() + 60 });
  assert.equal(slow.timedOut, true);
  assert.ok(slow.files < 80);
  const pm = require('../../local/project-map.js');
  const walk = await pm.walkFolder(root, { describe: false, scan: true, deadline: Date.now() + 60 });
  assert.equal(walk.timedOut, true);
  assert.equal((await scanFolder(root)).timedOut, false, '默认不设时限');
  await ensureRepo({ path: root }, state, undefined, undefined, { walk });
  assert.ok(fs.existsSync(path.join(root, '.git')), '重数一遍后照样存好');
});
