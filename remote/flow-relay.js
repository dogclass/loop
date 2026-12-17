'use strict';
// 执行者沙箱里的小转发器（安全批次第 1 批 #45）：沙箱是断网的（--unshare-net），
// 在沙箱自己的回环上开一个口，接到挂进来的 /run/vpsc-egress.sock（沙箱外 flow.js 的 CONNECT 代理，只放行公网），
// 给执行者设 HTTP(S)_PROXY / ALL_PROXY，然后照常起执行者，继承标准输入输出和退出码。
// 这个文件被单独挂进沙箱（/run/vpsc-relay.js），沙箱里没有 remote/ 其他文件：只能用 Node 自带模块。
const net = require('net');
const { spawn } = require('child_process');

const SOCK = '/run/vpsc-egress.sock';

function proxyEnv(base, url) {
  const env = { ...base };
  for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY']) {
    env[name] = env[name.toLowerCase()] = name === 'NO_PROXY' ? 'localhost,127.0.0.1,::1' : url;
  }
  return env;
}

function listenRelay(sock, port, ready) {
  const relay = net.createServer((client) => {
    const up = net.connect(sock);
    for (const [socket, peer] of [[client, up], [up, client]]) {
      socket.on('error', () => socket.destroy());
      socket.on('close', () => peer.destroy());
    }
    client.pipe(up).pipe(client);
  });
  relay.on('error', (e) => { console.error('沙箱转发器启动失败：' + e.message); process.exit(1); });
  relay.listen(port, '127.0.0.1', () => ready(relay));
}

function runWithProxy(command, args, sock = SOCK) {
  const launch = () => listenRelay(sock, 0, (relay) => {
    const child = spawn(command, args, { env: proxyEnv(process.env, 'http://127.0.0.1:' + relay.address().port), stdio: 'inherit' }); // guard:ok 继承调用方终端（stdio inherit）
    child.once('error', (e) => { console.error(e.message); process.exit(1); });
    // 被信号结束的照样用信号结束自己，外面看到的和不经转发器时一样（超时 / 取消靠这个认）
    child.once('exit', (code, signal) => { if (signal) { relay.close(); process.kill(process.pid, signal); } else process.exit(code ?? 1); });
  });
  if (process.env.VPSC_GATEWAY_PORT) listenRelay('/run/vpsc-gateway.sock', Number(process.env.VPSC_GATEWAY_PORT), launch);
  else if (process.env.VPSC_FREELLM_PORT) listenRelay('/run/vpsc-freellm.sock', Number(process.env.VPSC_FREELLM_PORT), launch);
  else launch();
}

if (require.main === module) runWithProxy(process.argv[2], process.argv.slice(3));
module.exports = { runWithProxy, proxyEnv };
