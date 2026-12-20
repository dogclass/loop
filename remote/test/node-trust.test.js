'use strict';
// N1 ④ 允许开跑只问一次：按 这台电脑 + 文件夹 记住；换文件夹、换电脑重新问；手机 / 飞书 / 主控不能代点
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const settings = require('../../local/node-config.js');
const { accept } = require('../../local/node-approval.js');
const { windowSigner } = require('../../local/window-sign.js');

const temp = t => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'node-trust-')); t.after(() => fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })); return d; };
const spec = { v: 1, id: 'j1', attempt: 1, project: 'big', subdir: '', mode: 'write', executor: 'codex', model: '', effort: '',
  account: '', prompt: '整理素材', verify: '', retries: 0, timeouts: { runMs: 300, verifyMs: 200 }, title: '整理素材' };

test('记录只在用户加进来的文件夹上，子项目跟着大文件夹；换了文件夹不算', () => {
  const cfg = { projects: [{ id: 'big', trusted: true }, { id: 'clip', parent: 'big' }, { id: 'other' }] };
  assert.equal(settings.trustedStart(cfg, cfg.projects[0]), true);
  assert.equal(settings.trustedStart(cfg, cfg.projects[1]), true);
  assert.equal(settings.trustedStart(cfg, cfg.projects[2]), false);
  assert.equal(settings.trustedStart(cfg, undefined), false);
});

test('节点自己核对：记过的文件夹不带窗口签名也接；没记过、外部来源照旧要签名；项目 / 执行者 / 清单照样查', t => {
  const dir = temp(t), signer = windowSigner(dir);
  const config = { projects: [{ id: 'big', path: '', executors: ['codex'], verify: [], trusted: true }, { id: 'clip', parent: 'big', path: '', executors: ['codex'], verify: [] },
    { id: 'other', path: '', executors: ['codex'], verify: [] }] };
  const run = s => accept(dir, signer.publicKey, s, config, Date.now(), 'win32');
  assert.equal(run(spec).id, 'big');
  assert.equal(run({ ...spec, project: 'clip' }).id, 'clip');
  assert.throws(() => run({ ...spec, project: 'other' }), /窗口签名与任务不符/, '换文件夹要重新问');
  assert.throws(() => run({ ...spec, taint: true }), /外部来源/);
  assert.throws(() => accept(dir, signer.publicKey, { ...spec, taint: true }, config, Date.now(), 'linux'), /窗口签名与任务不符/);
  assert.throws(() => run({ ...spec, executor: 'agy' }), /未允许这个执行者/);
  assert.throws(() => run({ ...spec, verify: 'npm run wipe' }), /验收命令不在允许清单/);
  // 带了签名照常核对，签错照样拒
  assert.throws(() => run({ ...spec, approval: { key: 'a'.repeat(64), at: Date.now(), nonce: 'b'.repeat(32), signature: 'c'.repeat(128) } }), /窗口签名与任务不符/);
});

test('协议：只有逐单批准的节点能报「已允许」', () => {
  const proto = require('../node-proto.js');
  const hello = { v: 1, node: 'pc', version: 't', platform: 'win32', concurrency: 1, executors: [{ id: 'codex' }], projects: [{ id: 'big', label: 'b', path: 'C:/b', trusted: true }] };
  assert.doesNotThrow(() => proto.checkHello({ ...hello, requiresApproval: true }));
  assert.throws(() => proto.checkHello({ ...hello, requiresApproval: false }));
  assert.throws(() => proto.checkHello({ ...hello, requiresApproval: true, projects: [{ ...hello.projects[0], trusted: 'yes' }] }));
});

async function loopFixture(t) {
  // 项目文件夹不能落在 AppData 里（节点设置拒收），Windows 上跟 helpers/home-node.js 一样放用户目录下
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(process.platform === 'win32' ? os.homedir() : os.tmpdir(), 'node-trust-')));
  const conf = path.join(home, '控制面'), big = path.join(home, '素材'), other = path.join(home, '别的');
  for (const d of [conf, big, other]) fs.mkdirSync(d);
  const f = require('../flow.js')({ HOME: home, CONF_DIR: conf, edition: 'loop', localControl: true }, { noTimers: true });
  t.after(() => f._t.saveNow());
  const signer = windowSigner(conf);
  const ui = require('../../local/node-console.js').controller(conf, () => 37691, async (p, b) => {
    const [code, r] = await f.handle(p, 'POST', new URLSearchParams(), () => ({ ...b, windowProof: signer.sign(b) }), 'console');
    assert.equal(code, 200, r.error);
  }, { callerDir: home });
  ui.bootstrap(require('../../local/caller-auth.js').readToken(home, true), signer);
  t.after(() => ui.stop());
  // 后注册的后跑：先收掉节点进程、落完盘，再删临时目录；反过来删的时候节点还在往控制面写，会 ENOTEMPTY
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  // 点允许时 ensure 会起一个真正的节点进程（带 ipc），不收掉测试进程就退不出去
  settings.update(conf, { name: 'local-pc', projects: [
    { id: 'big', label: '素材', path: big, verify: [], copyIgnored: [], executors: ['codex'] },
    { id: 'other', label: '别的', path: other, verify: [], copyIgnored: [], executors: ['codex'] }] }, true);
  const hello = trusted => f.nodes.handle('local-pc', '/node/hello', { v: 1, node: 'local-pc', platform: process.platform, version: 'test',
    concurrency: 3, requiresApproval: true, executors: [{ id: 'codex' }],
    projects: [{ id: 'big', label: '素材', path: big, ...(trusted && { trusted: true }) }, { id: 'other', label: '别的', path: other }] });
  const poll = async () => (await f.nodes.handle('local-pc', '/node/poll', { v: 1, running: [] })).jobs;
  const detail = async id => (await f.handle('/flow/job', 'GET', new URLSearchParams({ id }), () => ({}), 'console'))[1];
  const create = project => f._t.create({ executor: 'codex', project, model: 'fixture', prompt: '读说明', mode: 'read' });
  return { f, ui, conf, big, hello, poll, detail, create };
}

test('第一次问一次、勾「以后不用再问」就记在这台电脑的节点设置里；之后这个文件夹直接开跑，别的文件夹照旧问', async t => {
  const { f, ui, conf, big, hello, poll, detail, create } = await loopFixture(t);
  await hello(false);
  const a = await create('big');
  assert.equal(a.status, 'awaiting-start');
  const start = (await detail(a.id)).start;
  await ui.action({ action: 'approve', node: 'local-pc', start, remember: true });
  assert.equal(settings.read(conf).projects.find(p => p.id === 'big').trusted, true);
  assert.deepEqual((await poll()).map(s => s.id), [a.id]);

  await hello(true); // 节点读到新设置后重新登记
  const b = await create('big');
  const got = await poll();
  assert.ok(got.some(s => s.id === b.id && !s.approval), f._t.jobs().find(x => x.id === b.id).log);
  const c = await create('other');
  assert.equal(f._t.jobs().find(x => x.id === c.id).status, 'awaiting-start', '换文件夹要重新问');

  // 保存设置不会把记录冲掉；换了文件夹路径就不算
  const cur = settings.read(conf);
  await ui.action({ action: 'save', config: { ...cur, projects: cur.projects.map(({ trusted, ...p }) => p) } });
  assert.equal(settings.read(conf).projects.find(p => p.id === 'big').trusted, true);
  const moved = path.join(path.dirname(big), '新素材'); fs.mkdirSync(moved);
  const cur2 = settings.read(conf);
  await ui.action({ action: 'save', config: { ...cur2, projects: cur2.projects.map(p => p.id === 'big' ? { ...p, path: moved } : p) } });
  assert.equal(settings.read(conf).projects.find(p => p.id === 'big').trusted, undefined);
});

test('已在等的单：节点报「已允许」后自动放行；撤销后又会问；手机、主控不能代点', async t => {
  const { f, ui, conf, hello, poll, create } = await loopFixture(t);
  await hello(false);
  const a = await create('big');
  assert.equal(a.status, 'awaiting-start');
  for (const actor of ['feishu', 'claude']) {
    const [code] = await f.handle('/flow/action', 'POST', new URLSearchParams(), () => ({ action: 'node-approve', id: a.id, specHash: 'a'.repeat(64) }), actor);
    assert.equal(code, 403, actor);
  }
  await hello(true);
  const job = f._t.jobs().find(x => x.id === a.id);
  assert.equal(job.status, 'queued');
  assert.match(job.log, /这个文件夹已允许在 local-pc 上直接开跑/);
  assert.deepEqual((await poll()).map(s => s.id), [a.id]);

  settings.update(conf, c => ({ projects: c.projects.map(p => p.id === 'big' ? { ...p, trusted: true } : p) }), true);
  await ui.action({ action: 'trust', project: 'big', on: false });
  assert.equal(settings.read(conf).projects.find(p => p.id === 'big').trusted, undefined);
  await hello(false);
  assert.equal((await create('big')).status, 'awaiting-start');
});
