'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { windowVerifier, checkKeyWrite, keyDir } = require('../window-proof.js');
const { testWindow } = require('./fixtures/window.js');

test('窗口签名绑定实际动作、单号、补丁和提交说明，拒绝篡改、过期、重放', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-sign-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sign = testWindow(dir), verify = windowVerifier(dir);
  const b = { id: 'j1', action: 'approve', sha256: 'a'.repeat(64), commit: '提交说明' };
  const signed = sign(b);
  assert.throws(() => verify(b), /请更新本机控制台/);
  for (const changes of [{ id: 'j2' }, { action: 'continue' }, { sha256: 'b'.repeat(64) }, { commit: '另一条' }]) {
    assert.throws(() => verify({ ...signed, ...changes }), /校验失败/);
  }
  for (const changes of [{ at: signed.windowProof.at + 1 }, { nonce: '0'.repeat(32) }, { signature: '0'.repeat(128) }]) {
    assert.throws(() => verify({ ...signed, windowProof: { ...signed.windowProof, ...changes } }), /校验失败/);
  }
  for (const skew of [-125000, 125000]) assert.throws(() => verify(sign(b, Date.now() + skew)), /过期/);
  verify(signed);
  assert.throws(() => verify(signed), /已使用/);
  verify(sign({ id: 'r1', action: 'continue' }));
  fs.rmSync(path.join(dir, keyDir), { recursive: true });
  assert.throws(() => verify(sign(b)), /公钥.*重连.*重新部署/);
});

test('文件接口拒绝写入 SSH 公钥目录及其内容，旁边的普通目录仍可上传', () => {
  const conf = path.resolve('conf');
  for (const [dir, name] of [[conf, keyDir], [path.join(conf, keyDir), 'new.pub'], [path.join(conf, keyDir, 'sub'), 'key']]) {
    assert.throws(() => checkKeyWrite(conf, dir, name), { status: 403 });
  }
  checkKeyWrite(conf, path.join(conf, keyDir + '-old'), 'new.pub');
});

test('HTTP 窗口头不能代替验收、代批和巡检签名，签名绑定路由与整份参数', async t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-window-write-')));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  const conf = path.join(dir, '.config', 'vpsc'), sign = testWindow(conf);
  fs.mkdirSync(path.join(conf, 'flow'));
  const patrol = path.join(conf, 'flow', 'patrol.json');
  fs.writeFileSync(patrol, JSON.stringify({ done: true, items: { [dir]: { cwd: dir, st: 'fail', at: Date.now() } } }));
  const api = require('../flow.js')({ HOME: dir, CONF_DIR: conf }, { noTimers: true, offlineExecutors: true });
  const server = require('./fixtures/agent-http.js').agentServer({ home: dir, conf, f: api });
  const { connect } = require('./fixtures/http-wire.js');
  const post = (p, b, headers = {}) => new Promise((resolve, reject) => {
    const req = require('node:http').request(new URL(p, 'http://test'), {
      createConnection: () => connect(server), method: 'POST', headers: { 'x-vpsc-token': 'main', ...headers },
    }, res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => resolve([res.statusCode, JSON.parse(text)]));
    });
    req.on('error', reject);
    req.end(JSON.stringify(b));
  });
  const forged = { 'x-vpsc-window': '1' };
  const write = (id, values) => sign({ action: 'flow-write', id, values });
  const signed = b => post('/flow/window-action', b);
  for (const [p, b] of [
    ['/flow/config', { dir, verify: 'true' }], ['/flow/config', { mcp_approve: true }],
    ['/flow/config', { verify_first: false }], ['/flow/config', { patrol_enabled: false }],
    ['/flow/config', { patrol_mins: 2 }], ['/flow/jobs', { save_verify: 'yes', cwd: dir, verify: 'true' }],
    ['/flow/patrol', { action: 'run' }], ['/flow/patrol', { action: 'ack', id: dir }],
    ['/flow/patrol', { action: 'unack', id: dir }], ['/flow/act', { action: 'patrol' }],
    ['/flow/act', { action: ['patrol'] }],
    ['/flow/act', { action: 'dispatch', args: { save_verify: true, verify: 'true', cwd: dir } }],
  ]) {
    assert.equal((await post(p, b, forged))[0], 403, p);
    assert.equal((await post(p, b))[0], 403, p);
  }
  const config = { dir, verify: 'npm test', mcp_approve: false, verify_first: true, patrol_mins: 7 };
  const b = write('/flow/config', config);
  assert.equal((await signed({ ...b, values: { ...config, verify: 'true' } }))[0], 403);
  assert.equal((await signed({ ...b, id: '/flow/patrol' }))[0], 403);
  assert.equal((await signed(write('/flow/action', { action: 'approve', id: 'x' })))[0], 403);
  assert.equal((await signed(sign({ action: 'sync-manage', id: 'x', values: {} })))[0], 403);
  assert.equal((await api.handle('/flow/window-action', 'POST', null, () => b, 'mcp'))[0], 403);
  const [code, saved] = await signed(b);
  assert.equal(code, 200, saved.error);
  assert.equal(saved.verify[dir], 'npm test');
  assert.equal(saved.mcpApprove, false);
  assert.equal(saved.verifyFirst, true);
  assert.equal((await signed(b))[0], 403, '不能重放');
  assert.equal((await signed(write('/flow/patrol', { action: 'ack', id: dir })))[0], 200);
  assert.ok(JSON.parse(fs.readFileSync(patrol)).items[dir].ackAt);
  assert.equal((await signed(write('/flow/patrol', { action: 'unack', id: dir })))[0], 200);
  assert.ok(!JSON.parse(fs.readFileSync(patrol)).items[dir].ackAt);
  const tick = t.mock.method(api._t.patrol, 'tick', async () => {});
  assert.equal((await signed(write('/flow/act', { action: 'patrol' })))[0], 200);
  assert.equal(tick.mock.callCount(), 1);
  const job = write('/flow/jobs', { cwd: dir, verify: 'npm test', save_verify: true, prompt: '检查' });
  assert.equal((await signed({ ...job, values: { ...job.values, prompt: '修改' } }))[0], 403);
  // 不启动执行者。用登记的内存节点验证两条派单入口都把签过的验收写在对应项目下。
  assert.equal((await post('/flow/nodes', sign({ action: 'add', name: 'worker', id: 'worker' })))[0], 200);
  await api.nodes.handle('worker', '/node/hello', { v: 1, node: 'worker', platform: 'linux', version: 'fake',
    concurrency: 1, requiresApproval: false, projects: [{ id: 'demo', label: '示例', path: '/display-only' }],
    executors: [{ id: 'cursor' }] });
  const args = { node: 'worker', project: 'demo', executor: 'cursor', mode: 'write', prompt: '核对',
    account: 'fixture', model: 'demo', save_verify: true, verify: 'first' };
  const settings = () => JSON.parse(fs.readFileSync(path.join(conf, 'flow', 'config.json'), 'utf8')).verify;
  const direct = await signed(write('/flow/jobs', args));
  assert.equal(direct[0], 200, direct[1].error);
  assert.equal(settings()['node:worker/demo'], 'first');
  const nested = { action: 'dispatch', args: { ...args, verify: 'second' } };
  const action = await signed(write('/flow/act', nested));
  assert.equal(action[0], 200, action[1].error);
  assert.equal(settings()['node:worker/demo'], 'second');
  assert.equal(settings()[dir], 'npm test');
  api._t.saveNow();
  assert.equal((await post('/flow/config', { retries: 1 }, forged))[0], 200);
  assert.equal((await post('/flow/config', { retries: 2 }))[0], 200);
});

test('签名写入保留本机版的巡检接口限制，回环版仍能用设置页开关', async t => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-local-proof-')));
  t.after(() => fs.promises.rm(home, { recursive: true, force: true, maxRetries: 3 }));
  for (const [edition, unavailable] of [['personal', 501], ['loop', 404]]) {
    const conf = path.join(home, edition);
    const sign = testWindow(conf);
    const file = path.join(conf, 'flow', 'patrol.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ done: true, items: { [home]: { cwd: home, st: 'fail', at: Date.now() } } }));
    const api = require('../flow.js')({ HOME: home, CONF_DIR: conf, localControl: true, edition },
      { noTimers: true, offlineExecutors: true });
    const write = (id, values) => api.handle('/flow/window-action', 'POST', new URLSearchParams(),
      () => sign({ action: 'flow-write', id, values }), 'client');
    const [code] = await write('/flow/patrol', { action: 'ack', id: home });
    assert.equal(code, unavailable, edition);
    assert.equal(JSON.parse(fs.readFileSync(file)).items[home].ackAt, undefined);
    const tick = t.mock.method(api._t.patrol, 'tick', async () => {});
    for (const action of ['patrol', ['patrol']]) {
      assert.equal((await write('/flow/act', { action }))[0], unavailable, edition);
    }
    assert.equal(tick.mock.callCount(), 0);
    if (edition === 'loop') {
      assert.equal((await write('/flow/config', { patrol_enabled: true }))[0], 200);
      assert.equal(api.cfg().patrolEnabled, true);
    }
  }
});

test('L3-01：revert 签名覆盖排序后的文件清单，已用 nonce 落盘跨重启防重放', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-l301-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let fakeNow = Date.now();
  const sign = testWindow(dir);
  const v1 = windowVerifier(dir, { now: () => fakeNow });
  const sha = 'a'.repeat(64);

  // 正例：文件集 A 的签名不能用来提交文件集 B，也不能去掉 files 变成整单回退
  const signedA = sign({ id: 'j1', action: 'revert', sha256: sha, files: ['b.js', 'a.js'] }, fakeNow);
  assert.throws(() => v1({ ...signedA, files: ['a.js', 'c.js'] }), /校验失败/);
  assert.throws(() => v1({ ...signedA, files: undefined }), /校验失败/);
  // 反例：文件顺序不同（排序一致）的同一份文件集可验过一次
  v1({ ...signedA, files: ['a.js', 'b.js'] });
  assert.throws(() => v1({ ...signedA, files: ['a.js', 'b.js'] }), /已使用/);

  // 模拟进程重启（新建 windowVerifier 实例）：120 秒内重放旧签名仍被拒
  const v2 = windowVerifier(dir, { now: () => fakeNow + 30000 });
  assert.throws(() => v2({ ...signedA, files: ['a.js', 'b.js'] }), /已使用/);

  // 反例：不同 nonce 的新签名（带或不带 files）均可正常通过
  const signedWhole = sign({ id: 'j2', action: 'revert', sha256: sha }, fakeNow + 30000);
  assert.throws(() => v2({ ...signedWhole, files: ['a.js'] }), /校验失败/);
  v2(signedWhole);

  // 同一进程两个实例（flow.js、sync.js）共用记录：各用一个 nonce 后重启，两个都不能重放
  const va = windowVerifier(dir, { now: () => fakeNow }), vb = windowVerifier(dir, { now: () => fakeNow });
  const s1 = sign({ id: 'j3', action: 'revert', sha256: sha }, fakeNow), s2 = sign({ id: 'j4', action: 'revert', sha256: sha }, fakeNow);
  va(s1); vb(s2);
  const v3 = windowVerifier(dir, { now: () => fakeNow + 1000 });
  assert.throws(() => v3(s1), /已使用/);
  assert.throws(() => v3(s2), /已使用/);
  // 过了有效期的记录在新实例里自然清掉，不会无限增长
  const v4 = windowVerifier(dir, { now: () => fakeNow + 200000 });
  v4(sign({ id: 'j5', action: 'revert', sha256: sha }, fakeNow + 200000));
  assert.equal(Object.keys(JSON.parse(fs.readFileSync(path.join(dir, 'window-nonces.json'), 'utf8'))).length, 1);

  // window-nonces.json 本身禁止经文件接口覆写
  assert.throws(() => checkKeyWrite(dir, dir, 'window-nonces.json'), { status: 403 });
});

test('L3-02：工具窗口签名覆盖 accounts（排序）与 resolvedMeta（规范化 JSON）', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-l302-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sign = testWindow(dir);
  const verify = windowVerifier(dir);
  const base = {
    action: 'tools-install',
    id: 'node-a',
    node: 'node-a',
    to: ['claude'],
    spec: { kind: 'mcp', name: 'x', command: 'npx', args: ['-y', '@org/x@1.0.0'] },
    accounts: ['slot-b', 'slot-a'],
    resolvedMeta: { pin: '1.0.0', trust: 'official', catalogId: 'mcp-x' },
  };
  const signed = sign(base);
  // 正例：签名后篡改 accounts 或 resolvedMeta 均被拒
  assert.throws(() => verify({ ...signed, accounts: ['slot-a', 'slot-c'] }), /校验失败/);
  assert.throws(() => verify({ ...signed, accounts: undefined }), /校验失败/);
  assert.throws(() => verify({ ...signed, resolvedMeta: { pin: '1.0.0', trust: 'community', catalogId: 'mcp-x' } }), /校验失败/);
  assert.throws(() => verify({ ...signed, resolvedMeta: undefined }), /校验失败/);
  // 反例：仅调整 accounts 顺序和 resolvedMeta 键顺序应验签通过
  verify({
    ...signed,
    accounts: ['slot-a', 'slot-b'],
    resolvedMeta: { catalogId: 'mcp-x', trust: 'official', pin: '1.0.0' },
  });
});
