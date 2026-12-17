'use strict';
// 执行者进度卡（控制面）：节点开跑就写一行（进度不再停在「等你允许在 X 上跑」）；act 事件折算成单子上的最近一步；
// 握手说认 act 才发（旧控制面整批 400 会丢单），旧节点不发 act 照常。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const makeFlow = require('../flow.js');

async function setup(t) {
  const root = fs.mkdtempSync(path.join(process.platform === 'win32' ? os.homedir() : os.tmpdir(), 'exec-progress-'));
  const conf = path.join(root, 'conf'), proj = path.join(root, 'proj');
  fs.mkdirSync(conf);
  fs.mkdirSync(proj);
  const f = makeFlow({ HOME: root, CONF_DIR: conf }, { offlineExecutors: true, noTimers: true });
  t.after(() => { f._t.saveNow(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); });
  await f.nodes.register({ action: 'add', name: 'worker' });
  const welcome = await f.nodes.handle('worker', '/node/hello', JSON.parse(JSON.stringify({ v: 1, node: 'worker', version: '1', platform: 'linux', sandboxed: 'bwrap', concurrency: 2,
    requiresApproval: false, executors: [{ id: 'opencode' }], projects: [{ id: 'p', label: '项目', path: proj }] })));
  const poll = () => f.nodes.handle('worker', '/node/poll', { v: 1, running: [] });
  const list = async () => (await f.handle('/flow/status', 'GET', new URLSearchParams(), () => ({}), 'console'))[1].jobs;
  return { f, welcome, poll, list };
}

test('控制面握手说认 act；节点开跑就写一行，列表的进度不再停在「等你允许」', async (t) => {
  const { f, welcome, poll, list } = await setup(t);
  assert.equal(welcome.actEvents, true);
  const j = await f._t.create({ node: 'worker', project: 'p', executor: 'opencode', mode: 'read', prompt: '看看 README 写了什么' });
  const [s] = (await poll()).jobs;
  const ev = (items) => f.nodes.handle('worker', '/node/events', { v: 1, id: j.id, attempt: s.attempt, items: items.map((i) => ({ at: Date.now(), ...i })) });
  await ev([{ kind: 'status', status: 'running', round: 1 }]);
  assert.equal(j.status, 'running');
  const row = (await list()).find((x) => x.id === j.id);
  assert.match(row.progress, /^OpenCode 开始在 worker 上做$/);
  // 旧节点：不发 act，照常
  assert.equal(row.act, undefined);
  // 新节点：act 按收到的时间折算（不靠节点时钟）
  const before = Date.now();
  await ev([{ kind: 'act', act: { step: '读 README.md', kind: 'read', tools: 3, files: 0, stepAgo: 5000, quietMs: 1000, alive: true } }]);
  assert.equal(j.act.step, '读 README.md');
  assert.equal(j.act.tools, 3);
  assert.ok(j.act.at <= Date.now() - 5000 && j.act.at >= before - 5000);
  assert.ok(j.act.alive >= before);
  // 只报「进程还在」的心跳：保留上一步
  await ev([{ kind: 'act', act: { tools: 3, quietMs: 40000, alive: true, busy: true } }]);
  assert.equal(j.act.step, '读 README.md');
  assert.equal(j.act.busy, true);
  const again = (await list()).find((x) => x.id === j.id);
  assert.equal(again.act.step, '读 README.md');
  // 格式不对的 act 整批拒收（节点只在握手说认时才发）
  await assert.rejects(ev([{ kind: 'act', act: { step: 1 } }]), /act/);
  // 第二轮开跑：上一轮的最近一步清掉，日志写明第几轮
  await ev([{ kind: 'status', status: 'verifying' }, { kind: 'status', status: 'running', round: 2 }]);
  assert.equal(j.act, undefined);
  assert.match(j.log.trim().split('\n').pop(), /OpenCode 开始在 worker 上做（第 2 轮）$/);
});
