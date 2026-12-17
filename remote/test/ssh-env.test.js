'use strict';
// 12-10 防封 S1：起 ssh / scp 只带白名单环境，本机 LANG、LC_*、TZ、代理、各家 key 不随 SendEnv 发到 VPS / 执行机
const test = require('node:test');
const assert = require('node:assert');
const { sshEnv } = require('../platform/ssh-env.js');
const { sshSpawnsWithoutEnv } = require('../../tools/guard.js');

const dirty = {
  LANG: 'zh_CN.UTF-8', LC_ALL: 'zh_CN.UTF-8', LC_CTYPE: 'x', TZ: 'Asia/Shanghai', TERM_PROGRAM: 'vscode',
  HTTPS_PROXY: 'http://127.0.0.1:7890', ALL_PROXY: 'socks5://x', ANTHROPIC_API_KEY: 'k', ANTHROPIC_BASE_URL: 'https://relay.example',
  OPENAI_API_KEY: 'o', CLAUDE_CONFIG_DIR: 'c', VPSC_DATA: 'd', NODE_OPTIONS: '--x', GIT_DIR: 'g',
};

test('Windows：只留 ssh 要的系统变量，名字不分大小写', () => {
  const env = sshEnv({}, { ...dirty, Path: 'C:\\bin', SystemRoot: 'C:\\Windows', USERPROFILE: 'C:\\Users\\a', TEMP: 't', ComSpec: 'cmd' }, 'win32');
  assert.deepEqual(env, { Path: 'C:\\bin', SystemRoot: 'C:\\Windows', USERPROFILE: 'C:\\Users\\a', TEMP: 't', ComSpec: 'cmd' });
});

test('Linux：只留 PATH / HOME / 用户名 / 代理密钥套接字', () => {
  const env = sshEnv({}, { ...dirty, PATH: '/usr/bin', HOME: '/home/a', USER: 'a', SSH_AUTH_SOCK: '/run/agent', TERM: 'xterm' }, 'linux');
  assert.deepEqual(env, { PATH: '/usr/bin', HOME: '/home/a', USER: 'a', SSH_AUTH_SOCK: '/run/agent' });
});

test('调用方要的变量照加，没值的不加', () => {
  const env = sshEnv({ SSH_ASKPASS: 'a', DISPLAY: undefined, N: 3 }, { PATH: 'p', LANG: 'x' }, 'linux');
  assert.deepEqual(env, { PATH: 'p', SSH_ASKPASS: 'a', N: '3' });
});

test('守卫认得出没带 sshEnv 的 ssh / scp 调用（跨行参数也算）', () => {
  const bad = [
    "const p = spawn(SSH_BIN, args, { stdio: 'pipe' });",
    "execFile(SSH_BIN, sshArgs(['-T', h, cmd]), { timeout }, cb);",
    "spawnSync(SCP_BIN, [...common, a, b], { stdio: 'inherit' });",
    "const child = spawn(ssh, ['-T',\n  '-l','root','--',host,command], { stdio: 'ignore' });",
    "spawn('x-terminal-emulator', ['-e', '/usr/" + "bin/ssh', ...args], { stdio: 'ignore' });",
    "spawn(ps, ['-Command', x], { env: { ...process.env, SSH: path.join(sys, 'OpenSSH/ssh.exe') } });",
  ];
  for (const s of bad) assert.deepEqual(sshSpawnsWithoutEnv(s), [1], s);
  assert.deepEqual(sshSpawnsWithoutEnv('a\nb\n' + bad[0]), [3], '报对行号');
  const good = [
    "const p = spawn(SSH_BIN, args, { stdio: 'pipe', env: sshEnv() });",
    "const child = spawn(ssh, ['-T',\n  host, command], { stdio: 'ignore', env: sshEnv() });",
    "spawn(SSH_BIN, [...sshArgs(c), command], { env: sshEnv(c) });",
    "execFile(KEYGEN, ['-q', '-t', 'ed25519'], { windowsHide: true }, cb);",
    "spawn(git, ['fetch'], { env });",
  ];
  for (const s of good) assert.deepEqual(sshSpawnsWithoutEnv(s), [], s);
});
