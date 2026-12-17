'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const account = require('../../local/win-box/account.js');
const cfg = require('../../local/node-config.js');
const { elevationScripts } = require('../../local/win-box/maintenance.js');
const { PS_EXE } = require('../../local/win-ps.js');
const platform = require('../platform/index.js');
const sources = path.dirname(require.resolve('../../local/win-box/account.js'));
const scripts = ['setup.ps1', 'undo.ps1', 'acl.ps1'];
const windows = process.platform === 'win32';
const dir = process.env.VPSC_TEST_RUNNER_STATE || path.resolve(__dirname, '../../.state');
const native = !windows ? '需要 Windows 登录会话、NTFS 和 Job Object' :
  account.changing(dir) !== 'ready' ? '需要已完成本批设置的节点状态目录（可用 VPSC_TEST_RUNNER_STATE 指定）' : false;

test('设置脚本带 BOM，盘根权限操作不递归，助手锁定独立桌面和作业限制', () => {
  for (const file of scripts) {
    const bytes = fs.readFileSync(path.join(sources, file));
    assert.deepEqual([...bytes.subarray(0, 3)], [239, 187, 191]);
    assert.doesNotMatch(bytes.toString(), /\s\/T(?:\s|$)|['"][DG]:\\/im);
  }
  const cs = fs.readFileSync(path.join(sources, 'vpsc-box.cs'), 'utf8');
  assert.doesNotMatch(cs, /\$"|\?\.|=>|nameof\s*\(|--desktop|--ui/);
  for (const word of ['0x20063', '0xf01ff', 'uint ui = 0xFF', '0x2000 | 0x400', 'CreateProcessWithLogonW', '0x4 | 0x400', 'TerminateJobObject(job']) assert.ok(cs.includes(word), word);
});
test('UAC 命令只接受设置或撤销，数组路径逐项按字面值传递', () => {
  const data = "D:\\Li’s 和 Li's PC\\node", allow = [data, 'C:\\Node'], deny = ['D:\\'];
  for (const action of ['setup', 'undo']) {
    const { launch, command } = elevationScripts(action, data, allow, deny);
    assert.match(launch, /Start-Process -Verb RunAs -Wait/);
    assert.ok(!launch.includes(data));
    assert.ok(launch.includes(account.encoded(command)));
    assert.ok(!command.includes(data));
    const paths = [...command.matchAll(/FromBase64String\('([A-Za-z0-9+/=]+)'\)/g)].map(m => Buffer.from(m[1], 'base64').toString());
    assert.deepEqual(paths.slice(1), [data, ...allow, ...deny]);
  }
  assert.throws(() => elevationScripts('unknown', data, allow, deny));
});
test('设置记录权限并扫描继承边界，撤销先清 ACL 再清账户', () => {
  const read = name => fs.readFileSync(path.join(sources, name + '.ps1'), 'utf8');
  const setup = read('setup'), undo = read('undo');
  for (const step of ['RandomNumberGenerator', 'Set-LocalUser', 'PasswordNeverExpires', 'UserMayChangePassword',
    'S-1-5-32-545', 'Remove-LocalGroupMember', "'CurrentUser'", '-LoadUserProfile', 'AreAccessRulesProtected',
    'ReparsePoint', '$RECYCLE.BIN', 'System Volume Information', 'protectedCount']) assert.ok(setup.includes(step), step);
  assert.ok(setup.includes("ChangeAcl $p '/grant:r' ':(OI)(CI)RX'"));
  for (const dir of ['$root', '$p']) assert.ok(setup.includes("ChangeAcl " + dir + " '/deny' ':(OI)(CI)F'"));
  assert.match(read('acl'), /Winlogon\\SpecialAccounts\\UserList/);
  const steps = ["'/remove:g'", 'ChangeAcl $p $op', 'Remove-CimInstance', 'Remove-LocalUser', 'Remove-ItemProperty', 'Remove-Item -LiteralPath $key'];
  let previous = -1;
  for (const step of steps) { const pos = undo.indexOf(step); assert.ok(pos > previous, step); previous = pos; }
  assert.ok(undo.includes("'/remove:d'"));
});
test('Windows PowerShell 5.1 解析三个脚本，不执行；系统 csc 以 C# 5 编译并复用哈希', {
  skip: !windows && '需要系统 Windows PowerShell 5.1 和 .NET Framework csc',
}, async t => {
  for (const file of scripts) execFileSync(PS_EXE, ['-NoProfile', '-NonInteractive', '-Command',
    '[void][ScriptBlock]::Create([IO.File]::ReadAllText(' + account.psString(path.join(sources, file)) + '))'], { stdio: 'pipe' });
  for (const source of Object.values(elevationScripts('setup', "D:\\Li's PC", ['D:\\Tools'], ['D:\\']))) {
    execFileSync(PS_EXE, ['-NoProfile', '-NonInteractive', '-Command',
      '[void][ScriptBlock]::Create(' + account.psString(source) + ')'], { stdio: 'pipe' });
  }
  // 用相同的参数表达式绑定到只回显 JSON 的脚本块。这里既不提权也不调用设置脚本。
  const state = "D:\\Li’s 和 Li's PC", allow = [state + '\\Node', 'C:\\Tools & Apps'], deny = ['G:\\', 'D:\\'];
  const command = elevationScripts('setup', state, allow, deny).command;
  const args = command.match(/( -StateDir [^;]+); exit \$LASTEXITCODE/)[1];
  const capture = '[Console]::OutputEncoding=New-Object Text.UTF8Encoding($false); ' +
    '& { param([string]$StateDir,[string[]]$Allow,[string[]]$Deny) ' +
    '@{state=$StateDir;allow=$Allow;deny=$Deny} | ConvertTo-Json -Compress }' + args;
  assert.deepEqual(JSON.parse(execFileSync(PS_EXE, ['-NoProfile', '-NonInteractive', '-EncodedCommand', account.encoded(capture)])),
    { state, allow, deny });
  const tmp = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'vpsc-compile-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }));
  await account.compile(tmp);
  const exe = account.helper(tmp), stamp = fs.statSync(exe).mtimeMs;
  await account.compile(tmp); assert.equal(fs.statSync(exe).mtimeMs, stamp);
});
test('Windows 真机检查账户、本人目录和拒绝盘，副本自身 Git 和标准流可用', { skip: native }, async t => {
  const health = await account.inspect(dir, cfg.read(dir));
  assert.deepEqual(health.items.filter(i => !i.ok), []);
  const root = path.join(dir, 'work');
  fs.mkdirSync(root, { recursive: true });
  const work = fs.mkdtempSync(path.join(root, 'runner-test-'));
  t.after(() => fs.rmSync(work, { recursive: true, force: true, maxRetries: 3 }));
  execFileSync(cfg.gitBinary(), ['init', '-q', '--template='], { cwd: work });
  await account.grant(work);
  const vars = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'safe.directory', GIT_CONFIG_VALUE_0: work.replaceAll('\\', '/') };
  const r = await account.asRunner(dir, process.execPath, ['-e', `const fs=require('fs');const bytes=fs.readFileSync(0);
    fs.writeFileSync('result',bytes);fs.writeSync(1,fs.readFileSync('result'));fs.writeSync(2,'err');process.exitCode=7`],
    { cwd: work, input: '标准流\n' });
  assert.equal(r.code, 7); assert.equal(r.stdout.toString(), '标准流\n'); assert.equal(r.stderr.toString(), 'err');
  // CreateProcessWithLogonW 命令行上限 1024 字符，提示词常有几千字：经 --inner 副本转起后原样到达。
  const argv = ['', 'a b', '结尾带空格和反斜杠 \\', '中间\\"引号', '长提示词 "引号" \\ & | % '.repeat(300)];
  const echo = await account.asRunner(dir, process.execPath, ['-e', "require('fs').writeFileSync(1,JSON.stringify({args:process.argv.slice(1),home:process.env.HOME,user:process.env.USERNAME}))", '--', ...argv],
    { cwd: work, vars: { HOME: work } });
  assert.equal(echo.code, 0);
  assert.deepEqual(JSON.parse(echo.stdout), { args: argv, home: work, user: 'vpsc-runner' });
  const sub = path.join(work, 'sub'); fs.mkdirSync(sub);
  const git = await account.asRunner(dir, cfg.gitBinary(), ['rev-parse', '--show-toplevel'], { cwd: sub, vars });
  assert.equal(git.code, 0); assert.equal(path.normalize(git.stdout.toString().trim()).toLowerCase(), work.toLowerCase());
  const { run } = require('../../local/node-executor.js');
  const [cmd, args] = platform.command('echo ok>"space name.txt"');
  const verify = await run(cmd, args, { cwd: work, box: { dir, vars }, rawCmd: true });
  assert.equal(verify.code, 0); assert.equal(fs.readFileSync(path.join(work, 'space name.txt'), 'utf8').trim(), 'ok');
});
test('Windows 结束助手后该单子孙 PID 全部退出', { skip: native }, async t => {
  await account.compile(dir);
  const root = path.join(dir, 'work');
  fs.mkdirSync(root, { recursive: true });
  const work = fs.mkdtempSync(path.join(root, 'runner-tree-'));
  t.after(() => fs.rmSync(work, { recursive: true, force: true, maxRetries: 3 }));
  await account.grant(work);
  const script = "const child=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},10000)'],{stdio:'ignore'});" +
    "require('fs').writeFileSync('pids',JSON.stringify([process.pid,child.pid]));setInterval(()=>{},10000)";
  const { run } = require('../../local/node-executor.js');
  const controller = new AbortController();
  const stopped = run(process.execPath, ['-e', script], { cwd: work, box: { dir, vars: {} }, signal: controller.signal }).then(
    () => '助手提前退出', error => error.message);
  t.after(async () => { controller.abort(); await stopped; });
  const pidFile = path.join(work, 'pids');
  const wait = ms => new Promise(r => setTimeout(r, ms));
  for (let i = 0; i < 300 && !fs.existsSync(pidFile); i++) await wait(50);
  const pids = JSON.parse(fs.readFileSync(pidFile));
  const alive = require('../../local/node-agent.js').alive;
  assert.ok(pids.every(alive));
  controller.abort(); assert.equal(await stopped, '已取消');
  for (let i = 0; i < 100 && pids.some(alive); i++) await wait(50);
  assert.ok(pids.every(pid => !alive(pid)));
});
