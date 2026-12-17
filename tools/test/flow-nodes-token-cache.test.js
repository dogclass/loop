'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const registry = require('../../remote/flow-nodes.js');
const { connect } = require('../../remote/test/fixtures/http-wire.js');
const { client } = require('../../remote/test/helpers/fake-node.js');

async function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'node-token-cache-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'nodes');
  const nodes = registry({ dir, jobs: () => [] });
  const server = http.createServer((req, res) => nodes.http(req, res, req.url, req.headers['x-vpsc-token'],
    (a, b) => a === b, false, (res, code, body) => { res.writeHead(code); res.end(JSON.stringify(body)); }));
  const register = async name => (await nodes.register({ action: 'add', name })).token;
  const hello = (token, node = 'worker') => client('http://test', token, { createConnection: () => connect(server) })('hello',
    { v: 1, node, platform: 'linux', version: 'fake', requiresApproval: false, projects: [], executors: [], concurrency: 1 });
  return { dir, root, nodes, register, hello, token: await register('worker'), file: path.join(root, 'worker.token') };
}

test('每次请求核文件属性，内容只读一次；换令牌、删除和新登记立即生效', async t => {
  const a = await setup(t), read = fs.readFileSync;
  let reads = 0;
  t.mock.method(fs, 'readFileSync', function(file, ...args) {
    if (file === a.file) reads++;
    return read.call(this, file, ...args);
  });
  const stamp = new Date('2025-01-02T03:04:05Z');
  fs.utimesSync(a.file, stamp, stamp);
  await a.hello(a.token); await a.hello(a.token);
  assert.ok(a.nodes.containsSecret(a.token)); assert.equal(reads, 1);

  const second = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(a.file, second);
  await assert.rejects(a.hello(a.token), { status: 401 }); await a.hello(second);
  assert.equal(reads, 2); assert.ok(!a.nodes.containsSecret(a.token));
  fs.utimesSync(a.file, stamp, stamp);
  await a.hello(second);
  const third = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(a.file, third + '\n');
  fs.utimesSync(a.file, stamp, stamp);
  await assert.rejects(a.hello(second), { status: 401 }); await a.hello(third);
  const fourth = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(a.file + '.new', fourth + '\n'); fs.utimesSync(a.file + '.new', stamp, stamp);
  fs.renameSync(a.file + '.new', a.file);
  await assert.rejects(a.hello(third), { status: 401 }); await a.hello(fourth);
  assert.equal(reads, 5);
  fs.unlinkSync(a.file);
  await assert.rejects(a.hello(fourth), { status: 401 });
  assert.ok(!a.nodes.containsSecret(fourth));
  await a.hello(await a.register('worker'));
  await a.hello(await a.register('another'), 'another');
  assert.equal(reads, 6);
});

test('缓存命中也拒绝链接令牌、链接根目录及普通文件根目录', async t => {
  const a = await setup(t);
  await a.hello(a.token);
  const moved = path.join(a.dir, 'moved');
  fs.renameSync(a.root, moved);
  fs.symlinkSync(moved, a.root, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(a.hello(a.token), { status: 401 });
  fs.unlinkSync(a.root);
  fs.writeFileSync(a.root, '');
  await assert.rejects(a.hello(a.token), { status: 401 });
  fs.unlinkSync(a.root); fs.renameSync(moved, a.root);
  await a.hello(a.token);
  const target = path.join(a.dir, 'outside');
  fs.renameSync(a.file, target);
  try { fs.symlinkSync(target, a.file, 'file'); }
  catch (e) {
    if (process.platform !== 'win32' || e.code !== 'EPERM') throw e;
    // 没有创建文件链接权限时，用真实目录联接的 lstat 模拟文件链接的属性。
    fs.renameSync(target, a.file);
    const link = path.join(a.dir, 'link');
    fs.symlinkSync(a.root, link, 'junction');
    const lstat = fs.lstatSync, linkStat = lstat(link);
    t.mock.method(fs, 'lstatSync', (p, ...args) => p === a.file ? linkStat : lstat(p, ...args));
  }
  await assert.rejects(a.hello(a.token), { status: 401 });
  assert.ok(!a.nodes.containsSecret(a.token));
});
