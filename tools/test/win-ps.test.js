'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { psEnv, PS_EXE } = require('../../local/win-ps.js');

test('调系统 PowerShell 的环境去掉继承的 PSModulePath（不分大小写），保留其他变量和附加值', () => {
  const saved = { a: process.env.PSModulePath, b: process.env.psmodulepath };
  process.env.PSModulePath = 'C:\\pwsh7\\Modules';
  try {
    const env = psEnv({ VPSC_X: '1' });
    assert.equal(Object.keys(env).some(k => k.toLowerCase() === 'psmodulepath'), false);
    assert.equal(env.VPSC_X, '1');
    assert.equal(env.PATH ?? env.Path, process.env.PATH ?? process.env.Path);
    assert.match(PS_EXE, /WindowsPowerShell[\\/]v1\.0[\\/]powershell\.exe$/);
  } finally {
    if (saved.a === undefined) delete process.env.PSModulePath; else process.env.PSModulePath = saved.a;
    if (saved.b !== undefined) process.env.psmodulepath = saved.b;
  }
});

test('个人版直连查询独立传脚本路径和 IPv4，带撇号和空格的路径不进入 PowerShell 源码', async () => {
  const path = require('node:path').win32;
  const fs = require('node:fs');
  const source = fs.readFileSync(require.resolve('../../local/server'), 'utf8');
  const routeCode = source.slice(source.indexOf('const ROUTE_PS1'), source.indexOf('if (!localControl && features.vpnRoute) setInterval'));
  const root = "C:\\Users\\O'Neil\\应用 目录", cfg = { host: '192.0.2.2', port: 2222 };
  const calls = [];
  const api = require('node:vm').runInNewContext(routeCode + '\n({ routeAction, checkRoute, route })', {
    path, cfg, ROOT: root, require, PS_EXE, psEnv, STATE_DIR: path.join(root, '.state'), process: { platform: 'win32' },
    features: { vpnRoute: true }, fs: { unlinkSync() {}, readFileSync: () => '{"ok":true}' },
    execFile(exe, args, opts, done) {
      calls.push({ exe, args, opts });
      done(null, args.includes('-File') ? '{"iface":"本机"}' : 'ok');
    },
  });
  await api.checkRoute();
  const status = calls[0];
  assert.equal(status.exe, PS_EXE);
  assert.equal(api.route.iface, '本机');
  assert.ok(!status.args.includes('-Command'));
  assert.equal(status.args[status.args.indexOf('-File') + 1], path.join(root, 'tools', 'direct-route.ps1'));
  assert.equal(status.args[status.args.indexOf('-Ip') + 1], cfg.host);
  assert.equal((await api.routeAction('test')).ok, true);
  const elevated = calls[1], command = elevated.args.at(-1);
  assert.ok(!command.includes(root) && !command.includes(cfg.host));
  assert.equal(elevated.opts.env.VPSC_PS, PS_EXE);
  assert.ok(elevated.opts.env.VPSC_ROUTE_ARGS.includes('"' + path.join(root, 'tools', 'direct-route.ps1') + '"'));
  assert.match(elevated.opts.env.VPSC_ROUTE_ARGS, /-Action test -Ip 192\.0\.2\.2 -Port 2222 -Out "/);
  const count = calls.length;
  for (const host of ["a'b", 'localhost', '10.0.0.1 ', '::1', '999.0.0.1']) {
    cfg.host = host;
    await api.checkRoute();
    await assert.rejects(api.routeAction('test'), /IPv4/);
  }
  cfg.host = '192.0.2.4';
  for (const port of [0, -1, 65536, 'x', '1 2', 4.2]) {
    cfg.port = port;
    await assert.rejects(api.routeAction('apply'), /端口/);
  }
  cfg.port = '22';
  for (const action of ['status', 'unknown']) await assert.rejects(api.routeAction(action), /不支持/);
  assert.equal(calls.length, count);
  assert.equal(api.route.busy, false);
});
