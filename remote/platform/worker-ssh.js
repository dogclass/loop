'use strict';
const { capsOf } = require('../executor-caps.js');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
// 连执行机用用户自己的 SSH 主机别名（不加 -F），配置里的 SendEnv 会生效：ssh 只拿白名单环境（12-10 防封 S1）
const { sshEnv } = require('./ssh-env.js');
// root、固定命令和严格主机密钥核对均由窗口指定。节点消息不能提供主机名或命令文本。
function validHost(host) { return typeof host === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9.-]{0,127}$/.test(host); }
function loginTerminal(host, id, executor) {
  if (!validHost(host) || !/^[a-f0-9-]{36}$/.test(id)) throw Error('登录连接参数无效');
  const port = capsOf(executor).loginForwardPort;
  const forward = port ? ['-o','ExitOnForwardFailure=yes','-L', `127.0.0.1:${port}:127.0.0.1:${port}`] : [];
  const args = ['-tt','-e','none','-o','ForwardAgent=no','-o','ForwardX11=no','-o','BatchMode=yes',
    '-o','StrictHostKeyChecking=yes', ...forward, '-l','root','--',host,
    '/usr/sbin/runuser', '-u','worker','--','/opt/node22/bin/node','/opt/vps-console/local/node-cli.js','browser-login',id];
  return new Promise((resolve, reject) => {
    // 参数均为固定文字、经过校验的 SSH 别名和节点请求编号。终端退出即结束连接。
    const win = process.platform === 'win32';
    const sys = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
    const proc = win ? spawn(path.join(sys,'WindowsPowerShell/v1.0/powershell.exe'),
      ['-NoProfile','-NonInteractive','-Command', "Start-Process -ErrorAction Stop -FilePath $env:VPSC_LOGIN_SSH -ArgumentList $env:VPSC_LOGIN_ARGV"],
      { stdio: 'ignore', windowsHide: true, env: sshEnv({ VPSC_LOGIN_SSH: path.join(sys, 'OpenSSH/ssh.exe'), VPSC_LOGIN_ARGV: args.join(' ') }) }) :
      spawn('x-terminal-emulator', ['-e', '/usr/bin/ssh', ...args], { stdio: 'ignore', env: sshEnv({ DISPLAY: process.env.DISPLAY, WAYLAND_DISPLAY: process.env.WAYLAND_DISPLAY, XAUTHORITY: process.env.XAUTHORITY }) }); // guard:ok 故意新开终端窗口
    proc.once('error', () => reject(Error('无法打开登录终端')));
    if (win) proc.once('close', code => code === 0 ? resolve() : reject(Error('无法打开登录终端')));
    else proc.once('spawn', () => { proc.unref(); resolve(); });
  });
}
function transfer(host, request) {
  if (!validHost(host)) throw Error('请输入已配置的 SSH 主机别名');
  const source = fs.readFileSync(path.join(__dirname, 'worker-update.js'), 'utf8');
  const command = '/opt/node22/bin/node -e ' + "'" +
    (source + '\nreceiveUpdate().catch(() => { process.exitCode = 1; });').replace(/'/g, "'\\''") + "'";
  const ssh = process.platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32/OpenSSH/ssh.exe') : '/usr/bin/ssh';
  return new Promise((resolve, reject) => {
    const child = spawn(ssh, ['-T','-o','BatchMode=yes','-o','StrictHostKeyChecking=yes','-o','ClearAllForwardings=yes',
      '-o','ConnectTimeout=10','-l','root','--',host,command], { stdio: ['pipe','ignore','ignore'], windowsHide: true, timeout: 240000, env: sshEnv() });
    child.stdin.on('error', () => {});
    child.once('error', () => reject(Error('无法启动 SSH 客户端')));
    child.once('close', code => code === 0 ? resolve() : reject(Error('执行机更新未获确认，请核对 SSH 管理连接和节点版本；新版启动或报到失败时执行机会自动回退')));
    child.stdin.end(JSON.stringify(request));
  });
}
module.exports = { loginTerminal, validHost, transfer };
