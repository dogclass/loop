'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const p = require('../node-proto.js');
const base = { v: 1, id: 'job-1', attempt: 1 };
const hello = { v: 1, node: 'test', version: '1', platform: 'win32', concurrency: 1, requiresApproval: false,
  projects: [{ id: 'demo', label: '项目', path: 'D:\\demo' }], executors: [{ id: 'codex', models: ['m'] }] };
const spec = { ...base, project: 'demo', subdir: '', mode: 'write', executor: 'codex', model: '', effort: '', account: 'auto',
  prompt: '任务', verify: 'npm test', retries: 1, timeouts: { runMs: 100, verifyMs: 100 }, title: '任务' };
const result = { ...base, status: 'ok', answer: '', rounds: 1, files: [], verifies: [{ code: 1, out: 'error', at: 1 }] };
const patch = { patch: 'YQ==', sha256: 'a'.repeat(64) };
test('任务、部分失败和合入回执在错误字段进入脱敏之前截到上限，非字符串仍拒', () => {
  for (const [check, fields, k] of [[p.checkApplied, { ...base, ok: false }, 'error'],
    ...['error', 'midErr', 'partialError'].map(key => [p.checkResult, result, key])]) {
    const text = '错'.repeat(8000);
    assert.equal(check({ ...fields, [k]: text })[k], text);
    // 超长只留结尾，开头被截断的半个词一起丢掉
    assert.equal(check({ ...fields, [k]: 'sk-前半截' + '{'.repeat(200000) + ' 真正原因' })[k], '真正原因');
    assert.ok(check({ ...fields, [k]: 'x'.repeat(9000) })[k].length <= 8000);
    assert.throws(() => check({ ...fields, [k]: ['伪装'] }), new RegExp('^Error: ' + k + ' 字段无效$'));
  }
});

for (const [name, valid, invalid] of [
  ['Hello', hello, { node: 'x/y', version: 0, concurrency: 11, requiresApproval: 0, platform: 'other', executors: [{ id: {} }],
    projects: [{ id: 'id', label: 'ok', path: 'x'.repeat(261) }] }],
  ['Poll', { v: 1, running: [base] }, { running: [{ id: '', attempt: 2 }] }],
  ['Events', { ...base, items: [{ at: 0, kind: 'log', text: '进展' }] }, { items: [{ at: 0, kind: 'status', status: 'applied' }] }],
  ['Spec', spec, { project: 'a/b', attempt: 0, id: '', subdir: '../x', retries: 4, mode: 'apply', prompt: null, carry: {} }],
  ['Result', result, { rounds: -1, status: 'applied', answer: 0, verifies: [{ code: 0, out: 'a'.repeat(6001), at: 1 }],
    files: [{ st: 'M', path: 'a', add: 1, del: 0, bin: false }], tok: { in: -1 }, patchSize: -1, carryFailed: 'false' }],
  ['ApplySpec', { ...base, ...patch, commitMsg: '合入' }, { commitMsg: {}, patch: '@@', sha256: 'x' }],
  ['Applied', { ...base, ok: true, commit: 'f'.repeat(40) }, { ok: null, commit: [], conflict: 0, error: {} }],
]) test(name + ' 契约，字段错误不回显内容', () => {
  const check = p['check' + name];
  assert.deepEqual(check(JSON.parse(JSON.stringify(valid))), valid);
  assert.throws(() => check({ ...valid, v: 2 }), /节点协议版本 2 不支持，请升级节点/);
  for (const [key, bad] of Object.entries(invalid)) assert.throws(() => check({ ...valid, [key]: bad }), /字段无效/, key);
  assert.throws(() => check({ ...valid, v: 'secret' }), e => !e.message.includes('secret'));
});

test('边界值、非 JSON 数据、修验收提示原文', () => {
  assert.deepEqual(p.ACCEPT, [p.V]);
  const cycle = {}; cycle.cycle = cycle;
  for (const invalid of [() => 1, Infinity, undefined, new Date(), BigInt(1), cycle]) {
    for (const [check, valid] of [[p.checkSpec, spec], [p.checkResult, result]])
      assert.throws(() => check({ ...valid, extension: invalid }));
  }
  for (const items of [Array(201).fill({ kind: 'log', at: 1, text: '' }), Array(100).fill({ kind: 'log', at: 1, text: '中'.repeat(1000) }),
    [{ kind: 'status', status: 'running', round: 5, at: 1 }], [{ kind: 'answer', at: 1, text: 'x'.repeat(20001) }], [{ kind: 'tok', at: 1, tok: { in: '2' } }]])
    assert.throws(() => p.checkEvents({ ...base, items }));
  assert.equal(p.fixPrompt('npm test', 1, '错'), '验收命令 `npm test` 没通过（退出码 1），输出最后部分：\n```\n错\n```\n请修好，让它通过。');
});

test('补丁大小按解码后的字节核对，验收日志和统计扩展也须可序列化', () => {
  const bytes = Buffer.from('改动');
  const r = { ...result, ...patch, patch: bytes.toString('base64'), patchSize: bytes.length,
    files: [{ path: 'text', st: 'M', add: 1, del: 1, bin: false }], hasTests: true, tok1: { in: 1 } };
  assert.doesNotThrow(() => p.checkResult(r));
  assert.throws(() => p.checkResult({ ...r, patchSize: 2 }), /patchSize/);
  assert.throws(() => p.checkResult({ ...r, hasTests: 'yes' }), /hasTests/);
  assert.throws(() => p.checkResult({ ...r, tok1: { out: -1 } }), /tok/);
});

test('验收回执检查起点名单、时间和新失败字段，老节点仍能回报', () => {
  const verifyBase = {code:1,parsed:true,fails:['旧问题'],at:2};
  const row = {...result.verifies[0],base:{code:1,n:1},newFails:['新问题'], sandboxSkipped:1};
  assert.doesNotThrow(() => p.checkResult({...result,verifyBase,verifies:[row]}));
  for (const changes of [{verifyBase:{...verifyBase,parsed:'是'}},{verifyBaseMs:-1},{verifies:[{...row,newFails:[5]}]}])
    assert.throws(() => p.checkResult({...result,...changes}),/字段无效/);
});

test('UX-C ①a 协议：hello 新能力只认布尔；轮次的快照 / 副本编号、结果的快照 / 轮号、按文件撤销的路径都按格式查', () => {
  assert.doesNotThrow(() => p.checkHello({ ...hello, codeSnapshot: true, codeSafeRewind2: true, codeTerminal: true, jobRevertFile: true }));
  assert.throws(() => p.checkHello({ ...hello, codeSnapshot: 'yes' }));
  assert.throws(() => p.checkHello({ ...hello, codeSafeRewind2: 'yes' }));
  const turn = { sessionId: 'cs1234567890', turnN: 2, seq: 2, project: 'demo', subdir: '', executor: 'claude', permMode: 'ask', prompt: 'x', sid: '', sessionAllows: [], todos: [] };
  assert.doesNotThrow(() => p.checkCodeTurnSpec({ ...turn, snap: { prev: 'a'.repeat(40) }, forkId: 'cs1234567890ab' }));
  assert.doesNotThrow(() => p.checkCodeTurnSpec({ ...turn, snap: { base: true } }));
  assert.throws(() => p.checkCodeTurnSpec({ ...turn, snap: { prev: 'HEAD' } }));
  assert.throws(() => p.checkCodeTurnSpec({ ...turn, snap: { base: true, path: '/x' } }));
  assert.throws(() => p.checkCodeTurnSpec({ ...turn, forkId: '../evil' }));
  const res = { v: 1, kind: 'code', sessionId: 'cs1234567890', turnN: 2, seq: 2, status: 'completed' };
  assert.doesNotThrow(() => p.checkCodeResult({ ...res, snap: { isGit: true, start: 'b'.repeat(40), end: 'c'.repeat(40) }, turnId: 'turn-1' }));
  assert.doesNotThrow(() => p.checkCodeResult({ ...res, snap: { isGit: false } }));
  assert.throws(() => p.checkCodeResult({ ...res, snap: { start: 'b'.repeat(40) } }));
  assert.throws(() => p.checkCodeResult({ ...res, turnId: 'a b' }));
  // 存底不卡对话 I：写闸门能力、轮次的 snap.gate、结果里存底没成功 / 钩子没挂上的标记
  assert.doesNotThrow(() => p.checkHello({ ...hello, codeWriteGate: true }));
  assert.throws(() => p.checkHello({ ...hello, codeWriteGate: 'yes' }));
  assert.doesNotThrow(() => p.checkCodeTurnSpec({ ...turn, snap: { base: true, gate: true } }));
  assert.doesNotThrow(() => p.checkCodeTurnSpec({ ...turn, snap: { prev: 'a'.repeat(40), gate: true } }));
  assert.throws(() => p.checkCodeTurnSpec({ ...turn, snap: { base: true, gate: 1 } }));
  assert.doesNotThrow(() => p.checkCodeResult({ ...res, snap: { isGit: true, end: 'c'.repeat(40), noSnap: 'failed', noSnapText: '磁盘满了', noHook: true } }));
  assert.throws(() => p.checkCodeResult({ ...res, snap: { isGit: true, noSnap: 'Bad Code' } }));
  assert.throws(() => p.checkCodeResult({ ...res, snap: { isGit: true, noSnapText: 'x'.repeat(301) } }));
  assert.throws(() => p.checkCodeResult({ ...res, snap: { isGit: true, noHook: 'yes' } }));
  const rv = { job: 'job-1', attempt: 1, project: 'demo', sha256: 'a'.repeat(64), commit: 'b'.repeat(40), msg: 'Revert' };
  assert.doesNotThrow(() => p.checkRevertSpec({ ...rv, files: ['src/a.js', '中文/b.txt'] }));
  for (const bad of ['../x', '/etc/passwd', 'C:\\x', 'a\\..\\b', '']) assert.throws(() => p.checkRevertSpec({ ...rv, files: [bad] }), undefined, bad);
});
