'use strict';
// node remote/test/helpers/fake-node.js http://127.0.0.1:7690 TOKEN_FILE NAME PROJECT=CLONE
// 传输只用 http。测试单固定生成一个新文件，不执行 prompt 或验收命令。
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const proto = require('../../node-proto.js');

function client(address, token, connection = {}) {
  return (route, value) => new Promise((resolve, reject) => {
    const req = http.request(new URL('/node/' + route, address), {
      ...connection, method: 'POST', headers: { 'content-type': 'application/json', 'x-vpsc-token': token }
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('error', reject);
      res.on('end', () => {
        try {
          const b = JSON.parse(Buffer.concat(chunks).toString());
          if (res.statusCode !== 200) throw Object.assign(Error('节点请求失败，HTTP ' + res.statusCode), { status: res.statusCode });
          resolve(b);
        } catch (e) { reject(e); }
      });
    });
    req.on('error', reject); req.end(JSON.stringify(value));
  });
}
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const filename = id => 'board-test-' + id + '.txt';
function fixturePatch(id) {
  const file = filename(id);
  return Buffer.from(`diff --git a/${file} b/${file}\nnew file mode 100644\n--- /dev/null\n+++ b/${file}\n@@ -0,0 +1 @@\n+board-6 ${id}\n`);
}
function fixtureResult(spec) {
  proto.checkSpec(spec);
  const file = filename(spec.id), bytes = fixturePatch(spec.id);
  const write = spec.mode === 'write';
  return proto.checkResult({ v: 1, id: spec.id, attempt: spec.attempt, status: 'ok', rounds: 1, verifies: [],
    answer: write ? '已生成测试文件。\n提交信息：添加节点验收文件' : '只读节点已完成检查。',
    files: write ? [{ st: 'A', path: file, add: 1, del: 0, bin: false }] : [],
    ...(write ? { patch: bytes.toString('base64'), sha256: hash(bytes), patchSize: bytes.length } : {}) });
}
function fixtureApply(spec, root) {
  proto.checkApplySpec(spec);
  const bytes = Buffer.from(spec.patch, 'base64'), file = filename(spec.id);
  const git = args => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Board Test',
    '-c', 'user.email=board-test@localhost', ...args], { cwd: root, stdio: ['ignore','pipe','pipe'], encoding: 'utf8' }).trim();
  const reply = { v: 1, id: spec.id, attempt: spec.attempt };
  try {
    if (hash(bytes) !== spec.sha256) throw Error('sha256');
    const previous = git(['log', '-1', '--format=%H%x20%B', '--', file]);
    if (previous.includes('VPSC-Job: ' + spec.id + '/' + spec.sha256)) return { ...reply, ok: true, commit: previous.split(' ')[0] };
    // 假节点只接受它自己会生成的文件，不能把任意补丁写进测试克隆。
    if (hash(fixturePatch(spec.id)) !== spec.sha256) throw Error('未知测试补丁');
    const temp = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'fixture-patch-'));
    try {
      const patch = path.join(temp, 'approved.patch');
      fs.writeFileSync(patch, bytes);
      git(['apply', '--index', '--binary', patch]);
    } finally { fs.rmSync(temp, { recursive: true, force: true }); }
    git(['commit', '--only', '-m', spec.commitMsg, '-m', 'VPSC-Job: ' + spec.id + '/' + spec.sha256, '--', file]);
    return { ...reply, ok: true, commit: git(['rev-parse', 'HEAD']) };
  } catch { return { ...reply, ok: false, conflict: true, error: '测试补丁合不进项目克隆' }; }
}
async function main([address, tokenFile, node, mapping]) {
  const i = mapping?.indexOf('=');
  if (!address || !tokenFile || !node || !(i > 0)) throw Error('用法：fake-node.js 控制面地址 令牌文件 节点名 项目ID=克隆目录');
  const root = fs.realpathSync.native(mapping.slice(i + 1)), project = mapping.slice(0, i);
  const post = client(address, fs.readFileSync(tokenFile, 'utf8').trim());
  const hello = proto.checkHello({ v: 1, node, version: 'fake-v1', platform: process.platform, concurrency: 1, requiresApproval: false,
    projects: [{ id: project, label: project, path: root }], executors: [{ id: 'codex' }, { id: 'cursor' }] });
  await post('hello', hello);
  const active = new Map();
  for (;;) {
    const running = [...active.values()].map(({ id, attempt }) => ({ id, attempt }));
    let batch;
    try { batch = await post('poll', { v: 1, running }); }
    catch (e) {
      if (e.status !== 409) throw e;
      active.clear(); await post('hello', hello); continue;
    }
    const acknowledge = async (route, value) => {
      try { await post(route, value); } catch (e) { if (e.status !== 409) throw e; }
      active.delete(value.id);
    };
    for (const k of batch.cancel) await acknowledge('result', { v: 1, ...k, status: 'cancelled', rounds: 0, verifies: [], files: [], answer: '' });
    // 隔一个长轮询再交结果，给人工实测留出断开节点的窗口。
    for (const spec of active.values()) await acknowledge('result', fixtureResult(spec));
    for (const spec of batch.jobs) {
      proto.checkSpec(spec);
      try { await post('events', { v: 1, id: spec.id, attempt: spec.attempt, items: [
        { kind: 'status', status: 'running', at: Date.now() }, { kind: 'log', text: '假节点在测试克隆中处理任务', at: Date.now() }] }); }
      catch (e) { if (e.status === 409) continue; throw e; }
      active.set(spec.id, spec);
    }
    for (const spec of batch.apply) {
      const reply = spec.project && spec.project !== project
        ? { v: 1, id: spec.id, attempt: spec.attempt, ok: false, error: '项目不在本节点' }
        : fixtureApply(spec, root);
      await acknowledge('applied', reply);
    }
  }
}
if (require.main === module) main(process.argv.slice(2)).catch(e => { console.error(e.message); process.exitCode = 1; });
module.exports = { client, fixtureResult, fixtureApply };
