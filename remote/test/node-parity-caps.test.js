'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { fixture, write } = require('./helpers/home-node.js');
const settings = require('../../local/node-config.js');
const proto = require('../node-proto.js');
const { capsOf } = require('../executor-caps.js');
const makeFlow = require('../flow.js');
const { agent } = require('../../local/node-agent.js');

const hello = { v: 1, node: 'worker', version: '1', platform: 'linux', sandboxed: 'bwrap',
  requiresApproval: false, concurrency: 1, boardTurns: true, projects: [{ id: 'demo', path: '/demo', label: 'demo' }] };
for (const [label, fields, resumes] of [
  ['旧节点省略 caps', {}, true],
  ['新节点收紧续接', { caps: { readonly: 'sandbox', resume: { supported: false }, models: ['vendor/demo'], version: '1.2.3', extra: 1 } }, false],
  ['新节点的 caps 有错', { caps: { resume: { supported: false }, models: [42] } }, true],
]) {
  test('新控制面登记、插话和领单 / ' + label, async t => {
    const a = fixture(t);
    const f = makeFlow({ HOME: a.temp, CONF_DIR: a.dir }, { offlineExecutors: true, noTimers: true });
    t.after(() => f._t.saveNow());
    await f.nodes.register({ action: 'add', name: 'worker' });
    await f.nodes.handle('worker', '/node/hello', { ...hello, lockCheck: true, executors: [{ id: 'opencode', ...fields }] });
    const info = f.nodes.describe('worker'), [ex] = info.executors;
    assert.equal(info.online, true);
    assert.equal(info.lockCheck, true);
    if (resumes) assert.deepEqual(ex, { id: 'opencode' });
    else {
      assert.deepEqual(ex, { id: 'opencode', models: ['vendor/demo'],
        caps: { resume: { supported: false }, models: ['vendor/demo'], version: '1.2.3' } });
      assert.deepEqual(info.executorVersions, { opencode: '1.2.3' });
    }
    const j = await f._t.create({ node: 'worker', project: 'demo', executor: 'opencode', prompt: '查看' }, { ticket: 'T1' });
    assert.equal(f._t.joinBoardComment(j, '补充', 1), resumes);
    const [spec] = (await f.nodes.handle('worker', '/node/poll', { v: 1, running: [] })).jobs;
    assert.equal(spec.executor, 'opencode');
    assert.equal(spec.board?.ticket, resumes ? 'T1' : undefined);
    if (resumes) {
      assert.equal(f._t.joinBoardComment(j, '运行中补充', 2), true);
      await f.nodes.handle('worker', '/node/hello', { ...hello, executors: [{ id: 'opencode', caps: { resume: { supported: false } } }] });
      const reply = await f.nodes.handle('worker', '/node/board-turn', { v: 1, id: j.id, attempt: spec.attempt, after: -1 });
      assert.deepEqual(reply, {});
    }
  });
}

test('旧控制面按 v1 字段登记新节点并继续 poll', async t => {
  const a = fixture(t), routes = [];
  // 实际调用节点的版本、登录和模型探测。只给它临时目录中的一个 CLI。
  const env = process.env;
  const previousHome = env.CODEX_HOME, edition = env.VPSC_EDITION;
  t.after(() => {
    if (previousHome === undefined) delete env.CODEX_HOME; else env.CODEX_HOME = previousHome;
    if (edition === undefined) delete env.VPSC_EDITION; else env.VPSC_EDITION = edition;
  });
  t.mock.method(require('node:os'), 'homedir', () => a.temp);
  env.VPSC_EDITION = 'loop';
  env.CODEX_HOME = require('node:path').join(a.temp, '.codex');
  write(env.CODEX_HOME, 'models_cache.json', JSON.stringify({ models: [{ slug: 'demo', visibility: 'list' }] }));
  write(a.temp, 'codex.js', "if (process.argv.includes('--version')) require('node:fs').writeSync(1, '1.2.3');");
  const executors = Object.fromEntries(settings.ids.map(id => [id, { bin: id === 'codex' ? a.config.executors.codex.bin : '' }]));
  settings.save(a.dir, { ...a.config, executors });
  let saved;
  const worker = agent({ dir: a.dir, owner: a.temp, disk: async () => undefined, selfCheck: async () => [],
    post: async (route, body) => {
      routes.push(route);
      if (route === 'hello') {
        // v1 接收器校验外层报文，只保存它认识的执行者字段。直接接收新版发送器的完整报文。
        assert.equal(body.v, 1);
        assert.deepEqual(body.executors[0].caps, { resume: { supported: true } });
        const executors = body.executors.map(({ id, accounts, models, modelCaps, unavailableSlots }) =>
          ({ id, ...(accounts && { accounts }), ...(models && { models }), ...(modelCaps && { modelCaps }), ...(unavailableSlots && { unavailableSlots }) }));
        saved = { executors, executorVersions: body.executorVersions, platform: body.platform };
        proto.checkHello({ ...body, executors });
        return { v: 1, leaseMs: 90000 };
      }
      return { jobs: [], apply: [], cancel: [] };
    } });
  try { await worker.step(); } finally { worker.stop(); }
  assert.ok(routes.includes('poll'));
  assert.deepEqual(saved.executors, [{ id: 'codex', models: ['demo'] }]);
  assert.deepEqual(saved.executorVersions, { codex: '1.2.3' });
});
test('可选 caps 畸形只丢该执行者的扩展，原有报文字段仍严格校验', () => {
  for (const bad of [[], 'bad', null, { version: false }, { models: ['sk' + '-' + 'x'.repeat(20)] }, { bad: NaN }]) {
    const message = { ...hello, executors: [{ id: 'codex', models: ['old'], caps: bad },
      { id: 'agy', caps: { resume: { supported: true }, roles: ['master'], gateway: true } }] };
    proto.checkHello(message);
    assert.deepEqual(message.executors, [{ id: 'codex', models: ['old'] }, { id: 'agy', caps: { resume: { supported: false } } }]);
    assert.equal(capsOf('agy', message.executors[1].caps).gateway, false);
  }
  assert.throws(() => proto.checkHello({ ...hello, executors: [{ id: 'codex', models: 1, caps: 'bad' }] }), /models/);
});
