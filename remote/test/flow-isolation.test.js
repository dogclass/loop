'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const execFile = require('node:util').promisify(require('node:child_process').execFile);
const { setTimeout: delay } = require('node:timers/promises');
const flow = require('../flow');

// 要真的 bwrap 沙箱和 /usr/bin/git：只在 Linux 上跑（VPS / CI），本机 Windows 跳过
const { noSandbox } = require('./fixtures/sandbox.js');
test('派单、验收与定时检查的隔离边界', { skip: noSandbox() }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-isolation-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const write = (name, contents) => {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, contents, { mode: 0o700 });
  };
  const repo = path.join(dir, 'repo');
  const conf = path.join(dir, '.config/vpsc');
  const token = '.config/vpsc/token', own = '.codex-test/auth.json';
  for (const name of [token, '.config/vpsc/gate.key', '.config/vpsc/window-keys/test.pub', own, '.codex/auth.json', '.claude-test/.credentials.json',
    '.gemini/oauth_creds.json', '.local/share/opencode/auth.json']) write(name, name);
  write('repo/sub/original', 'original');
  write('repo/node_modules/dep', 'original dependency');
  write('repo/package.json', '{"devDependencies":{"dep":"1.0.0"}}'); // 声明了依赖，按需规则才会带 node_modules
  write('repo/.gitignore', '/node_modules/\n');
  fs.symlinkSync(conf, path.join(repo, 'outside'));
  const netns = fs.readlinkSync('/proc/self/ns/net');
  // 真正尝试读取和写入；用宿主绝对路径、沙箱 HOME 和副本中的链接分别核对。
  write('repo/sub/check', `#!/bin/bash
set -eu
test "$PWD" = /work/sub
for f in "$HOME/${token}" '${conf}/token' ../outside/token "$HOME/.codex/auth.json" '${dir}/${own}' '${dir}/.gemini/oauth_creds.json' '${dir}/.claude-test/.credentials.json' '${dir}/.local/share/opencode/auth.json'; do
  if cat "$f" > /dev/null 2>&1; then exit 10; fi
done
if (echo damaged > '${repo}/sub/original') 2>/dev/null; then exit 11; fi
test -z "\${SSH_AUTH_SOCK:-}\${VPSC_TEST_SECRET:-}"
test "$(readlink /proc/self/ns/net)" != '${netns}'
test ! -e /run/user/$(id -u)/bus
test ! -S /run/vpsc-egress.sock
test -z "\${HTTPS_PROXY:-}"
echo work-only > check-output
test "$(cat ../node_modules/dep)" = 'original dependency'
if (echo copy > ../node_modules/dep) 2>/dev/null; then exit 15; fi
echo cache > ../node_modules/.cache/x
mkdir -p ../target && echo built > ../target/out
echo checks-passed
`);
  write('.local/bin/codex', `#!/bin/sh
set -eu
test "$(cat "$HOME/.codex/auth.json")" = '${own}'
if (echo refresh > "$HOME/.codex/auth.json") 2>/dev/null; then exit 16; fi
test ! -e '${conf}/token'
test ! -e '${conf}/gate.key'
test ! -e '${conf}/window-keys/test.pub'
test ! -e "$HOME/.config/vpsc/gate.key"
test ! -e "$HOME/.local/share/opencode/auth.json"
test ! -e '${dir}/.codex/auth.json'
test "$(readlink /proc/self/ns/net)" != '${netns}'
test -S /run/vpsc-egress.sock
test "$HTTPS_PROXY" = "$https_proxy"
test "$HTTP_PROXY" = "$ALL_PROXY"
test "$NO_PROXY" = "localhost,127.0.0.1,::1"
case "$HTTPS_PROXY" in http://127.0.0.1:*) ;; *) exit 13 ;; esac
# 真实回环转发器 → 挂入的 socket → 沙箱外代理。不需要 DNS 或任何公网流量。
/usr/bin/python3 - <<'CHECK'
import os, socket, urllib.parse
proxy = urllib.parse.urlsplit(os.environ["HTTPS_PROXY"])
with socket.create_connection((proxy.hostname, proxy.port), timeout=5) as client:
    client.sendall(b"CONNECT 127.0.0.1:443 HTTP/1.1\\r\\nHost: localhost\\r\\n\\r\\n")
    assert client.makefile("rb").readline().startswith(b"HTTP/1.1 403 ")
CHECK
if [ -f readonly ]; then
  if (echo changed >> readonly) 2>/dev/null; then exit 12; fi
  echo read-passed
else
  if (echo copy > ../node_modules/dep) 2>/dev/null; then exit 15; fi
  echo edited > original
  echo write-passed
fi
`);
  const git = (...args) => execFile('git', args, { cwd: repo, env: { PATH: '/usr/bin:/bin', HOME: dir, GIT_CONFIG_NOSYSTEM: '1' } });
  await git('init', '-q');
  await git('add', '.');
  await git('-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base');
  const api = flow({ HOME: dir, CONF_DIR: conf, getAi: () => ({ list: async () => ({ accounts: [{ slot: 'test', loggedIn: true }] }) }) }, { execIdleMs: 3000 });
  const call = (p, b, id) => api.handle('/flow/' + p, b ? 'POST' : 'GET', new URLSearchParams({ id }), () => b, 'console');
  const success = async (...args) => {
    const [rc, data] = await call(...args);
    assert.equal(rc, 200, data.error);
    return data;
  };
  async function until(read, done) {
    const end = Date.now() + 15000;
    while (Date.now() < end) {
      const data = await read();
      if (done(data)) return data;
      await delay(25);
    }
    assert.fail('等待任务状态超时');
  }
  const job = { cwd: path.join(repo, 'sub'), executor: 'codex', account: 'test', prompt: '测试', retries: 0, needs_approval: true };
  const dispatch = async (fields) => {
    const { id } = await success('jobs', { ...job, ...fields });
    return until(() => success('job', null, id), (j) => j.endedAt && ['done', 'failed', 'awaiting'].includes(j.status));
  };
  await success('config', { isolation: 'paused' });
  assert.equal((await success('status')).isolation.ok, false);
  assert.match((await call('jobs', job))[1].error, /没隔离/);
  await success('config', { isolation: 'required' });
  const status = await success('status');
  assert.ok(status.isolation.ok, status.isolation.reason);

  // 向父进程注入假的令牌变量和 socket 地址，子进程不能继承。
  const keys = ['VPSC_TEST_SECRET', 'SSH_AUTH_SOCK'];
  const previous = keys.map((k) => process.env[k]);
  for (const k of keys) process.env[k] = path.join(conf, 'fake-socket');
  t.after(() => keys.forEach((k, i) => { if (previous[i] === undefined) delete process.env[k]; else process.env[k] = previous[i]; }));
  await t.test('写任务只用所选账号，验收读令牌和写真目录均被拒绝', async () => {
    const j = await dispatch({ mode: 'write', verify: 'bash ./check' });
    assert.equal(j.status, 'awaiting', j.log);
    assert.equal(j.verifyResult.code, 0, j.verifyResult.out);
    assert.match(j.verifyResult.out, /checks-passed/);
    assert.deepEqual(j.verifyResult.base, {code:0,n:0});
    assert.equal(fs.readFileSync(path.join(repo, 'sub/original'), 'utf8'), 'original');
    assert.equal(fs.readFileSync(path.join(repo, 'node_modules/dep'), 'utf8'), 'original dependency');
    assert.ok(j.fileList.some((f) => f.path === 'sub/original'));
    assert.ok(!j.fileList.some((f) => f.path.startsWith('node_modules/')));
  });
  await t.test('起点只挂旧用例，通过后保留风险，验收日志给出判法', async () => {
    const verify = "printf 'TAP version 13\\nnot ok 1 - 旧用例\\n1..1\\n'; exit 1";
    const j = await dispatch({ mode: 'write', verify });
    assert.equal(j.verifyResult.code, 0, j.log);
    assert.match(j.log, /这次没新挂/);
    assert.ok(j.risk.some(r => r.includes('起点验收就有 1 条测试挂')));
  });
  await t.test('定时检查独立建副本，通过后保留结果并清理', async () => {
    const schedule = await success('schedules', { ...job, action: 'save', on: false, every_minutes: 15, check: 'bash ./check' });
    assert.ok((await success('schedules', { action: 'run', id: schedule.id })).checking);
    const s = await until(async () => (await success('schedules')).list[0], (s) => !s.checking && s.lastSt);
    assert.equal(s.lastSt, 'check-ok', s.note || JSON.stringify(s.lastCheck));
    assert.match(s.lastCheck.out, /checks-passed/);
    assert.equal(fs.existsSync(path.join(repo, 'sub/check-output')), false);
    assert.equal(fs.readFileSync(path.join(repo, 'node_modules/dep'), 'utf8'), 'original dependency');
  });
  await t.test('非 Git 只读任务在只读副本运行，拒绝直接选主目录及账号目录', async () => {
    write('notes/readonly', 'original');
    const j = await dispatch({ cwd: path.join(dir, 'notes'), mode: 'read' });
    assert.equal(j.status, 'done', j.log);
    assert.match(j.answer, /read-passed/);
    assert.equal(fs.readFileSync(path.join(dir, 'notes/readonly'), 'utf8'), 'original');
    for (const cwd of [dir, conf, path.join(dir, '.codex-test')]) assert.equal((await call('jobs', { ...job, cwd }))[0], 400);
  });
  await t.test('OpenCode 只收到本家的登录文件，权限请求被拒即停止写任务', async () => {
    // #83：已装好的插件依赖只读挂进去（免得每单现装卡死），同目录的密钥和配置不跟着进去
    write('.config/opencode/node_modules/@opencode-ai/plugin/package.json', '{"name":"@opencode-ai/plugin"}');
    write('.config/opencode/package.json', '{"dependencies":{"@opencode-ai/plugin":"1.0.0"}}');
    write('.config/opencode/freellm.key', 'secret');
    write('.opencode/bin/opencode', `#!/bin/sh
set -eu
test -r "$HOME/.config/opencode/node_modules/@opencode-ai/plugin/package.json"
test -r "$HOME/.config/opencode/package.json"
! touch "$HOME/.config/opencode/node_modules/x" 2>/dev/null
test ! -e "$HOME/.config/opencode/freellm.key"
test -r "$HOME/.local/share/opencode/auth.json"
test ! -e "$HOME/.codex/auth.json"
test ! -e '${conf}/token'
test ! -e '${conf}/gate.key'
test ! -e '${conf}/window-keys/test.pub'
test ! -e "$HOME/.config/vpsc/gate.key"
if [ "$1" = models ]; then echo provider/model; exit 0; fi
for arg do [ "$arg" != --auto ] || exit 14; done
echo partial > original
echo '{"part":{"type":"text","text":"partial"}}'
echo '{"part":{"type":"tool","state":{"status":"error","error":"rejected permission"}}}'
`);
    const j = await dispatch({ mode: 'write', executor: 'opencode', verify: 'true' });
    assert.equal(j.status, 'failed', j.log);
    assert.match(j.error, /人工确认/);
    assert.equal(j.verifyResult, null);
    assert.equal(fs.readFileSync(path.join(repo, 'sub/original'), 'utf8'), 'original');
  });
  await t.test('执行者出过声后长时间不再输出：按卡住超时结束，不占满一小时', async () => {
    write('.opencode/bin/opencode', `#!/bin/sh
echo '{"part":{"type":"text","text":"thinking"}}'
exec sleep 600
`);
    const started = Date.now();
    const j = await dispatch({ mode: 'read', executor: 'opencode' });
    assert.equal(j.status, 'failed', j.log);
    assert.match(j.error + '\n' + j.log, /没有任何输出，按卡住超时结束/);
    assert.ok(Date.now() - started < 12000, '应在空闲上限后不久结束');
  });
  assert.deepEqual(fs.readdirSync(path.join(dir, '.cache/vpsc-flow')), []);
  // 等最后一次延迟保存完成，再释放测试目录。
  await delay(400);
});

test('登录文件与依赖按已打开的 fd 只读挂载，改换文件名不改变 fd', { skip: process.platform !== 'linux' }, (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-fd-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const conf = path.join(dir, 'conf'), account = path.join(dir, '.codex'), tmp = path.join(dir, 'job');
  const j = { executor: 'codex', tmp, wt: path.join(tmp, 'work'), roDeps: ['node_modules'] };
  const dep = path.join(j.wt, 'node_modules'), src = path.join(account, 'auth.json');
  for (const d of [conf, account, dep, path.join(j.wt, 'target'), path.join(j.wt, 'vendor')]) fs.mkdirSync(d, { recursive: true });
  fs.symlinkSync(account, path.join(dep, '.vite')); // 缓存位置是链接时不挂临时盘
  fs.writeFileSync(src, 'fixture');
  const { _t } = flow({ HOME: dir, CONF_DIR: conf }, { noTimers: true });
  const fds = [];
  t.after(() => fds.forEach((fd) => fs.closeSync(fd)));
  // target、vendor 和执行者自己建的不锁；node_modules 只读，工具缓存给临时盘
  assert.deepEqual(_t.dependencyMounts(j, fds), ['--ro-bind-fd', '3', '/work/node_modules',
    '--tmpfs', '/work/node_modules/.cache', '--tmpfs', '/work/node_modules/.vite-temp']);
  assert.equal(fs.readlinkSync('/proc/self/fd/' + fds[0]), dep);
  const { mounts } = _t.executorFiles(j, process.execPath, fds);
  assert.deepEqual(mounts.slice(-3), ['--ro-bind-data', '4', '/home/worker/.codex/auth.json']);
  assert.ok(!mounts.includes(src));
  fs.renameSync(src, src + '.old');
  fs.writeFileSync(path.join(conf, 'other'), 'other');
  fs.symlinkSync(path.join(conf, 'other'), src);
  const child = require('node:child_process').spawnSync('/bin/sh', ['-c', 'cat <&4'], {
    stdio: ['ignore', 'pipe', 'pipe', ...fds], encoding: 'utf8',
  });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout, 'fixture');
  assert.throws(() => _t.executorFiles(j, process.execPath, fds), { code: 'ELOOP' });
  fs.renameSync(account, account + '-old');
  fs.rmSync(path.join(account + '-old', 'auth.json'));
  fs.renameSync(path.join(account + '-old', 'auth.json.old'), path.join(account + '-old', 'auth.json'));
  fs.symlinkSync(account + '-old', account);
  assert.throws(() => _t.executorFiles(j, process.execPath, fds), /路径已改变/);
});
