'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const red = require('../redlines.js');
const verify = require('../flow-verify.js');
const proto = require('../node-proto.js');
const { fixture, write } = require('./helpers/home-node.js');
const { runJob } = require('../../local/node-work.js');
const { helloProject } = require('../../local/node-config.js');
const { accept } = require('../../local/node-approval.js');
const { windowSigner } = require('../../local/window-sign.js');
const rule = { id: 'grading', title: '评分', keywords: ['GRADE'], paths: ['bank/*/task.json', 'src/**/core.js'], verify: ['node check.js'] };
const config = rules => JSON.stringify({ version: 1, rules });
const policy = config([rule]);

test('从最近仓库根读普通文件，校验版本、字段、命令、数量、大小', t => {
  const a = fixture(t);
  assert.equal(red.load(a.root), null);
  assert.equal(red.repoRoot(require('path').join(a.root, 'a/b/c/d/e/f/g')), a.root);
  for (const text of ['{', '{}', config([{ ...rule, impact: 1 }]), config([{ ...rule, verify: 'a' }]),
    config([{ ...rule, verify: ['x'.repeat(501)] }]), config(Array(51).fill(rule)), config([rule, rule]), config([{ ...rule, paths: {} }]),
    JSON.stringify({ version: 1, checks: { bom: { '.ps1': 'maybe' } } }), ' '.repeat(65537)]) {
    write(a.root, '.vpsc/redlines.json', text);
    assert.throws(() => red.load(a.root), /红线规则文件不合法/);
  }
  write(a.root, '.vpsc/redlines.json', policy);
  const project = helloProject(a.project, () => false);
  assert.deepEqual(project.redlines, { sha256: red.load(a.root).sha256, text: policy });
});

test('关键词、正文路径、glob 与改名前路径；命令去重及只记前三个文件', () => {
  const s = red.parse(config([rule, { id: 'shell', title: '外壳', paths: ['desktop/**'], verify: ['npm test','second'], risk: '需重装', impact: true }]));
  for (const text of ['grade', '请看 src/core.js', 'bank/q/task.json']) assert.deepEqual(red.match(s.rules, { text }).pre, ['grading']);
  const files = ['desktop/a','desktop/b/c','desktop/x','desktop/y'].map(path => ({ path }));
  files.push({ from: 'src/a/b/core.js', path: 'bank/a/b/task.json' });
  assert.deepEqual(red.match(s.rules, { files: ['bank/a/b/task.json'] }).actual, []);
  const j = { redlines: s, verify: 'npm test', files };
  const log = [];
  for (let i = 0; i < 2; i++) verify.attachRed(j, red.actualFields(j, files), t => log.push(t));
  assert.deepEqual(j.redVerify, ['node check.js', 'second']); assert.equal(log.length, 2);
  assert.ok(red.risk(j).includes('触犯红线「外壳」：需重装（命中文件：desktop/a、desktop/b/c、desktop/x）'));
  assert.ok(red.risk(j).includes('红线「外壳」要求先交影响面说明，本单没有'));
});

test('运行时依赖按包名、BOM 按最终字节，中文提交说明可省略', async () => {
  const options = { noNewDeps: true, bom: { '.bat':'never', '.ps1':'nonascii', '.txt':'always' }, commitZh:true };
  const contents = { 'lib/package.json': JSON.stringify({ dependencies:{a:'2',b:'1'}, optionalDependencies:{c:'1'},peerDependencies:{d:'1'},devDependencies:{e:'1'} }),
    'a.bat':'\uFEFFascii', 'b.ps1':'中', 'c.ps1':'ascii', 'd.txt':'ascii' };
  const files = Object.keys(contents).map(path => ({ path, st:'M' }));
  const reasons = await red.checks(options, files, '提交信息：fix', (name, before) => before ? '{"dependencies":{"a":"1"}}' : contents[name]);
  for (const n of ['b','c','d']) assert.ok(reasons.includes('触犯红线「零依赖」：新增运行时依赖 ' + n));
  assert.equal(reasons.length,7);
  assert.ok(!reasons.some(r => r.includes('c.ps1')));
  for (const answer of ['', '提交信息：修复']) assert.deepEqual(await red.checks(options, [], answer), []);
});

test('节点开跑签名绑定红线命令、规则和影响面指纹，本机核对允许清单和真目录', t => {
  const a = fixture(t);
  write(a.root, '.vpsc/redlines.json', policy);
  const s = { ...a.spec, redSha256: red.load(a.root).sha256, redVerify: ['second'], impactSha256: 'f'.repeat(64) };
  const signer = windowSigner(a.dir), signed = { ...s, approval: signer.sign({ action:'node-approve', id:s.id, specHash:proto.specHash(s) }) };
  const run = spec => accept(a.dir, signer.publicKey, spec, a.config);
  for (const change of [{ redVerify: [] }, { redSha256:'a'.repeat(64) }, { impactSha256:undefined }])
    assert.notEqual(proto.specHash(s), proto.specHash({ ...s,...change }));
  assert.throws(() => run(signed), /红线验收命令不在允许清单：second/);
  a.project.verify.push('second'); run(signed);
  write(a.root, '.vpsc/redlines.json', policy + '\n');
  assert.throws(() => run(signed), /红线规则已变，请重新派单/);
});

test('节点原验收后按改动补挂，失败返工、输出截尾、不允许的补挂不执行', async t => {
  const a = fixture(t);
  a.scenario({ retry:true });
  const cmds = ['node check.js', 'echo 1', '未允许'];
  write(a.root, '.vpsc/redlines.json', config([{ ...rule, paths:['output.txt'], verify:cmds }]));
  a.project.verify.push(cmds[1]);
  const events = [], spec = { ...a.spec, verify:'', redVerify:[], redSha256:red.load(a.root).sha256 };
  const r = await runJob({ ...a,spec,emit:e => events.push(e) });
  assert.equal(r.status,'ok',r.error); assert.equal(r.rounds,2);
  assert.deepEqual(r.redResults.map(x => [x.cmd,x.code]), [[cmds[0],0],[cmds[1],0],[cmds[2],null]]);
  assert.equal(r.redResults[1].out.trim(),'1');
  assert.match(r.redResults[2].out,/不在允许清单/);
  assert.ok(events.some(e => e.text?.includes('补挂红线验收')));
  assert.equal(proto.checkResult(r),r);
});

test('copyIgnored 原件上千个时，按改动补挂红线也不撑爆命令行（Windows 32K 上限）', async t => {
  const a = fixture(t);
  for (let i = 0; i < 1500; i++) write(a.root, `bank/tasks/第${i % 30}套/答案/很长很长的原件文件名-${String(i).padStart(5, '0')}.docx`, 'x');
  write(a.root, '.vpsc/redlines.json', config([{ ...rule, paths:['output.txt'], verify:['node check.js'] }]));
  const spec = { ...a.spec, verify:'', redVerify:[], redSha256:red.load(a.root).sha256 };
  const r = await runJob({ ...a, spec });
  assert.equal(r.status, 'ok', r.error);
  assert.deepEqual(r.redResults.map(x => [x.cmd, x.code]), [['node check.js', 0]]);
  assert.ok(!r.files.some(f => f.path.startsWith('bank/')));
});

test('环境命令保留退出码，超时和后续未跑的命令都有记录，输出只保留末尾', async () => {
  const cmds = ['base','timeout','later'], s = red.parse(config([{ ...rule,verify:cmds }]));
  s.pre = [rule.id];
  const j = { redlines:s,redVerify:cmds,files:[] };
  j.redResults = red.resultRows(j);
  await assert.rejects(verify.runRed(j.redResults, cmd => ({
    code:cmd === 'base' ? 0 : 128, timeout:cmd === 'timeout', out:'头' + '字'.repeat(3000),
  })),/超时/);
  assert.deepEqual(j.redResults.map(r => r.code),[0,null,null]);
  assert.equal(j.redResults[0].out,'字'.repeat(3000));
  assert.deepEqual(red.risk(j),['红线验收没跑完：timeout','红线验收没跑完：later']);
  j.redResults = red.resultRows(j);
  await assert.rejects(verify.runRed(j.redResults, () => ({ code:127,out:'命令不存在' })),/跑不起来/);
  assert.equal(j.redResults[0].code,127); assert.equal(verify.passed(j),false);
});
