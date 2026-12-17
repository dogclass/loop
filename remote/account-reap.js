'use strict';
// 登录终端登录成功后调用：node account-reap.js codex <槽位>
// 让控制台服务关掉这个号还挂着的进程（旧的常驻进程、没关的登录终端里的 codex），不让账号一直留在进程里。
// 判断和动手都在服务里（知道哪些号正被工作流单用着）；这里只负责转达，失败也不影响登录结果。
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

// 返回给终端看的一句话，从不抛错
function reap({ tool, slot, port = Number(process.env.VPSC_AGENT_PORT) || 7690, confDir, timeout = 15000 }) {
  let token;
  try { token = fs.readFileSync(path.join(confDir || require('./platform/index.js').confDir(os.homedir()), 'token'), 'utf8').trim(); }
  catch { return Promise.resolve('（没读到控制台令牌，跳过清理旧进程）'); }
  return new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/ai/account-reap', timeout,
      headers: { 'x-vpsc-token': token, 'content-type': 'application/json' } }, (res) => {
      let s = ''; res.setEncoding('utf8'); res.on('data', (d) => { s += d; });
      res.on('end', () => {
        let r = {};
        try { r = JSON.parse(s) || {}; } catch { /* 非 JSON */ }
        if (res.statusCode !== 200) return resolve('（清理旧进程没成功：' + (r.error || 'HTTP ' + res.statusCode) + '）');
        if (r.busy || r.skipped) return resolve('（' + (r.busy || r.skipped) + '）');
        resolve(r.stopped ? '已关掉这个号残留的 ' + r.stopped + ' 个后台进程。' : '这个号没有残留的后台进程。');
      });
    });
    req.on('timeout', () => req.destroy(new Error('超时')));
    req.on('error', (e) => resolve('（清理旧进程没成功：' + e.message + '）'));
    req.end(JSON.stringify({ tool, slot }));
  });
}

if (require.main === module) {
  const [tool, slot] = process.argv.slice(2);
  reap({ tool, slot }).then((msg) => console.log(msg));
}
module.exports = { reap };
