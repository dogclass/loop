'use strict';
const fs = require('node:fs');
// 这些用例验证派单、登录和构建，Windows ACL 本身由平台测试覆盖。对临时夹具用普通文件，避免每次状态落盘都启动 PowerShell。
module.exports = function fixtureIo(platform, replace) {
  if (process.platform !== 'win32') return;
  replace(platform, 'privateDir', dir => fs.mkdirSync(dir, { recursive: true }));
  replace(platform, 'privateRead', file => fs.readFileSync(file, 'utf8'));
  replace(platform, 'privateWrite', (file, bytes, opts) => fs.writeFileSync(file, bytes, { flag: opts?.exclusive ? 'wx' : 'w' }));
  replace(platform, 'privateAppendFd', (file, exclusive) => fs.openSync(file, exclusive ? 'ax' : 'a'));
};
