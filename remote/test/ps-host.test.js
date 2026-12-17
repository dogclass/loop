'use strict';
// 常驻 PowerShell（remote/platform/ps-host.js）：结果、报错和每次单独起 powershell.exe 一样；常驻进程死了退回老办法。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const win = process.platform === 'win32';
const PF = path.join(__dirname, '..', 'platform', 'private-file.ps1');
const CT = path.join(__dirname, '..', '..', 'local', 'caller-token.ps1');

test('常驻 PowerShell：读写私有文件、令牌、报错都和单独起一样；后面的调用不再等几秒', (t) => {
  const host = require('../platform/ps-host.js');
  if (!win) {
    // 别的平台不起常驻进程，直接按老办法单独调用（这里没有 powershell.exe，报找不到程序）
    assert.throws(() => host.run(PF, ['read', __filename]), (e) => e.code === 'ENOENT');
    return;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ps-host-中文-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sub = path.join(dir, '私有');
  host.run(PF, ['directory', sub]);
  const file = path.join(sub, '秘密.tmp');
  host.run(PF, ['write', file], Buffer.from('你好 secret').toString('base64'));
  const t0 = Date.now();
  assert.equal(Buffer.from(host.run(PF, ['read', file]), 'base64').toString('utf8'), '你好 secret');
  assert.ok(Date.now() - t0 < 1500, '常驻后的调用应在毫秒级');
  // 权限没收紧的文件照旧拒，stderr 里仍有 PRIVATE-IO 原因（win32.js 靠它写进报错）
  const loose = path.join(dir, 'loose.txt');
  fs.writeFileSync(loose, 'x');
  assert.throws(() => host.run(PF, ['read', loose]), (e) => e.status === 1 && /^PRIVATE-IO .*Unsafe ACL/m.test(e.stderr));
  // 令牌：开关参数、封存、私有临时目录，结果和单独起的 powershell.exe 一致
  const token = path.join(sub, 'caller.token');
  const made = host.run(CT, [token, '-Create']).trim();
  assert.match(made, /^[0-9a-f]{64}$/);
  const direct = execFileSync(host.PS_EXE, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', CT, token], { encoding: 'utf8', windowsHide: true }).trim();
  assert.equal(direct, made);
  const sealed = host.run(CT, [path.join(sub, 'w.key'), '-Create', '-Seal']).trim();
  assert.equal(host.run(CT, [path.join(sub, 'w.key'), '-Seal']).trim(), sealed);
  assert.match(host.run(CT, [path.join(sub, 'x-'), '-PrivateDirectory']).trim(), /^[0-9a-f]{32}$/);
  assert.throws(() => host.run(CT, [path.join(sub, 'missing.token')]), (e) => e.status === 1);
  // 常驻进程停掉后退回每次单独起，结果不变
  host.stop();
  assert.equal(host.run(CT, [token]).trim(), made);
});
