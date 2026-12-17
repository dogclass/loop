'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const platform = require('../platform/index.js');
const cfg = require('../../local/node-config.js');
const { lock, alive, pidOf, nextDelay } = require('../../local/node-agent.js');
const { controller } = require('../../local/node-console.js');
const { run } = require('../../local/node-executor.js');
const { fixture, write } = require('./helpers/home-node.js');
const { windowSigner } = require('../../local/window-sign.js');
const wait = ms => new Promise(r => setTimeout(r,ms));
test('配置边界覆盖本人目录、受保护祖先和后代、非顶层，以及窗口设置校验', t => {
  const a = fixture(t), home = path.join(a.temp,'home');
  for (const n of ['AppData','nested/.ssh','.ssh','.codex','.claude-team']) fs.mkdirSync(path.join(home,n,'proj'),{ recursive:true });
  const insideDir = path.join(a.dir,'repo'); fs.mkdirSync(insideDir);
  for (const p of [home,a.temp,path.parse(home).root,a.dir,insideDir,...['AppData','.ssh','.codex','.claude-team','nested/.ssh/proj'].map(n=>path.join(home,n))])
    assert.throws(()=>cfg.projectRoot(p,a.dir,home),/受保护/);
  fs.mkdirSync(path.join(a.root,'src'));
  for (const p of [path.join(a.root,'src'), path.join(a.temp,'absent'),home + '-missing']) assert.throws(()=>cfg.projectRoot(p,a.dir,home));
  assert.equal(cfg.projectRoot(a.root,a.dir,home),a.root);
  // N1 ③：concurrency 0 = 自动（合法），超出 0–10 或不是整数才拒
  assert.doesNotThrow(()=>cfg.validate({...a.config,concurrency:0},a.dir));
  for (const fields of [{ concurrency:-1 },{ concurrency:11 },{ concurrency:1.5 },{name:'..'},{projects:[{...a.project,copyIgnored:['../ssh/*']}]}])
    assert.throws(()=>cfg.validate({...a.config,...fields},a.dir));
  if (process.platform !== 'win32') {
    const file = path.join(a.dir,'node.json'); assert.equal(fs.statSync(file).mode & 0o777,0o600);
    fs.chmodSync(file,0o644); assert.throws(()=>cfg.read(a.dir),/权限/);
  }
});
test('配置目录链接与上级检查按真实路径执行', t => {
  const a = fixture(t), alias = path.join(a.temp,'alias');
  fs.symlinkSync(a.dir,alias,process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(()=>cfg.projectRoot(alias,a.dir));
});
test('Windows 大小写和 ACL：配置目录受保护，私有文件拒绝继承权限', {skip:process.platform !== 'win32' && '需要 Windows 的路径比较和文件 ACL'}, t => {
  const a = fixture(t);
  assert.throws(()=>cfg.projectRoot(a.dir.toUpperCase(),a.dir), /受保护/);
  const file = path.join(a.dir,'node.json');
  assert.equal(cfg.read(a.dir).enabled,true);
  cp.execFileSync('icacls.exe',[file,'/inheritance:e'],{stdio:'ignore'});
  assert.throws(()=>cfg.read(a.dir),/权限/);
});
test('Windows 配置目录的 8.3 别名也在保护范围内', { skip: process.platform !== 'win32' && '需要 cmd 和启用短名的 Windows 卷' }, t => {
  const a = fixture(t);
  const short = cp.execFileSync('cmd.exe', ['/u /d /s /c "for %I in ("' + a.dir + '") do @echo %~sI"'],
    { encoding: 'utf16le', windowsVerbatimArguments: true }).trim();
  if (short.toLowerCase() === a.dir.toLowerCase()) return t.skip('当前卷没有生成 8.3 短名');
  // CI windows（英文代码页）里 cmd 对中文目录名给出的短名打不开，本机中文 Windows 正常；拿不到可用短名就跳过
  if (!fs.existsSync(short)) return t.skip('cmd 给出的短名在本机打不开：' + JSON.stringify(short));
  assert.equal(platform.inside(a.dir, short), true, JSON.stringify({ dir: a.dir, short }));
  assert.throws(() => cfg.projectRoot(short, a.dir), /受保护/);
});
test('Windows 联接不能把已跟踪的源文件重定向到项目外', { skip: process.platform !== 'win32' && '需要 Windows 目录联接' }, async t => {
  const a = fixture(t);
  write(a.root, 'nested/file', 'tracked'); a.git('add', 'nested/file');
  const outside = path.join(a.temp, 'outside');
  write(outside, 'file', 'outside');
  fs.renameSync(path.join(a.root, 'nested'), path.join(a.root, 'moved'));
  fs.symlinkSync(outside, path.join(a.root, 'nested'), 'junction');
  const result = await require('../../local/node-work.js').runJob(a);
  assert.equal(result.status, 'failed'); assert.equal(result.rounds, 0);
  assert.equal(fs.readFileSync(path.join(outside, 'file'), 'utf8'), 'outside');
});
test('Windows cmd 使用原文、taskkill 终止孙进程', {skip:process.platform !== 'win32' && '需要原生 cmd.exe 和 taskkill /T 的 Windows 进程树'}, async t => {
  const a = fixture(t);
  const [bin,args] = platform.command('echo hello world> "a file.txt"');
  const r = await run(bin,args,{ cwd:a.root,rawCmd:true });
  assert.equal(r.code,0); assert.equal(fs.readFileSync(path.join(a.root,'a file.txt'),'utf8').trim(),'hello world');
  const pidFile = path.join(a.dir,'grandchild.pid');
  const parent = path.join(a.dir,'parent.js');
  write(a.dir,'parent.js',`const child=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},10000)'],{stdio:'ignore'});require('fs').writeFileSync(process.argv[2],String(child.pid));setInterval(()=>{},10000);`);
  const ctrl = new AbortController();
  const done = run(parent,[pidFile],{signal:ctrl.signal,timeout:10000});
  for (let i=0; i<300 && !fs.existsSync(pidFile); i++) await wait(15);
  const pid = Number(fs.readFileSync(pidFile,'utf8'));
  ctrl.abort(); await assert.rejects(done,/已取消/); assert.equal(alive(pid),false);
});
test('单实例回收旧锁；清掉 PSModulePath、隧道变量和令牌；断线退避封顶', t => {
  const a = fixture(t); const release = lock(a.dir);
  assert.equal(pidOf(a.dir),process.pid); assert.equal(lock(a.dir),null); release();
  write(a.dir,'node.lock','{"pid":2147483647}'); const reclaimed = lock(a.dir); assert.equal(typeof reclaimed,'function'); reclaimed();
  const vars = ['VPSC_TOKEN','PSModulePath','SSH_AUTH_SOCK','CONSOLE_TOKEN'];
  const old = Object.fromEntries(vars.map(k=>[k,process.env[k]]));
  try { for (const k of vars) process.env[k]='sensitive'; const env = cfg.cleanEnv(); for (const k of vars) assert.equal(env[k],undefined); }
  finally { for (const k of vars) if (old[k] === undefined) delete process.env[k]; else process.env[k]=old[k]; }
  assert.deepEqual([1000,2000,4000,8000,16000,30000].map(nextDelay),[2000,4000,8000,16000,30000,30000]);
});
test('控制台启动器退出后节点仍独立存活；停用后释放锁', async t => {
  const a = fixture(t);
  platform.privateWrite(path.join(a.dir,'node.token'),'f'.repeat(64)); windowSigner(a.dir);
  const launcher = path.join(a.temp,'launch.js');
  const moduleName = require.resolve('../../local/node-console.js');
  fs.writeFileSync(launcher,`require(${JSON.stringify(moduleName)}).controller(process.argv[2],()=>17690).ensure()`);
  await run(process.execPath,[launcher,a.dir]);
  let pid;
  for (let i=0;i<300 && !(pid=pidOf(a.dir));i++) await wait(25);
  assert.ok(alive(pid));
  t.after(()=>{if (pidOf(a.dir)===pid && alive(pid)) process.kill(pid);});
  let removed;
  const consoleNode=controller(a.dir,()=>17690,async (route,body)=>{removed={route,body};return {ok:true};});
  await consoleNode.action({action:'disable'});
  assert.equal(removed.route,'/flow/nodes'); assert.equal(removed.body.action,'remove'); assert.ok(!fs.existsSync(path.join(a.dir,'node.token')));
  for(let i=0;i<300 && pidOf(a.dir);i++) await wait(25);
  assert.equal(pidOf(a.dir),undefined);
});
