'use strict';
// 沙箱共用件：flow.js 和执行节点用的是同一份，单独拆出来之后核对关键约束没丢。
const test = require('node:test');
const assert = require('node:assert/strict');
const sandbox = require('../sandbox.js');
const flow = require('../flow.js');

test('flow.js 对外的代理函数就是共用件里的那一份', () => {
  assert.equal(flow.publicTarget, sandbox.publicTarget);
  assert.equal(flow.outboundProxy, sandbox.outboundProxy);
});
test('每种网络模式都断网、清环境、丢权限，验收和 Codex 执行者放行嵌套用户空间', () => {
  for (const [net, executor, nested] of [['executor', 'codex', true], ['executor', 'agy', false], ['private', 'codex', true]]) {
    const [cmd, args] = sandbox.boxCommand(net, ['--ro-bind', '/a', '/b'], '/work', '/bin/true', ['x'], executor);
    assert.equal(cmd, '/usr/bin/bwrap');
    for (const flag of ['--unshare-all', '--unshare-net', '--die-with-parent', '--clearenv', '--cap-drop']) assert.ok(args.includes(flag), flag);
    assert.equal(args.includes('--disable-userns'), !nested);
    assert.ok(args.indexOf('/b') < args.indexOf('--remount-ro'), '挂载要在只读重挂之前');
    assert.deepEqual(args.slice(-3), ['--', '/bin/true', 'x']);
  }
});
test('出网代理只认公网地址', async () => {
  const lookup = async () => [{ address: '10.0.0.5' }];
  await assert.rejects(sandbox.publicTarget('inner.example:443', lookup, () => ({})), /只允许公网/);
});

test('终端登录 OpenCode 时 tmux 也传入合并后的权限', {skip: process.platform === 'win32'}, async t => {
  const fs = require('fs'), path = require('path'), os = require('os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'opencode-login-'));
  t.after(() => fs.rmSync(dir,{recursive:true,force:true}));
  fs.mkdirSync(path.join(dir,'bin'));
  fs.writeFileSync(path.join(dir,'bin/tmux'), '#!/bin/sh\nprintf "%s\\n" "$@"\n',{mode:0o700});
  fs.symlinkSync(process.execPath,path.join(dir,'bin/node'));
  const result = await require('util').promisify(require('child_process').execFile)('bash',[require.resolve('../term.sh'),'x-login','test','opencode'],
    {env:{...process.env,HOME:dir,OPENCODE_CONFIG_CONTENT:'{"model":"已有"}'},encoding:'utf8'});
  const args = result.stdout.split('\n');
  const i = args.findIndex(a => a.startsWith('OPENCODE_CONFIG_CONTENT='));
  assert.equal(args[i-1],'-e');
  assert.deepEqual(JSON.parse(args[i].split('=').slice(1).join('=')),{model:'已有',permission:{external_directory:'deny'}});
});
