'use strict';
// 标准 Linux 执行节点的沙箱：路径换算、执行者程序挂载、登录文件读回、协议上报和节点接单判断。
// 真跑 bubblewrap 的几条只在开得了沙箱的 Linux 上跑（工作流验收沙箱里不能再套一层，跳过）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const box = require('../../local/linux-box.js');
const { run } = require('../../local/node-executor.js');
const cfg = require('../../local/node-config.js');
const { agent } = require('../../local/node-agent.js');
const proto = require('../node-proto.js');
const nodes = require('../flow-nodes.js');
const { privateWrite } = require('../platform/index.js');

const linux = process.platform === 'linux';
const sandboxSkip = require('./fixtures/sandbox.js').noSandbox();
function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'linuxbox-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

test('主机路径只换算副本和当单家目录，别处一律拒绝', () => {
  const job = { work: path.resolve('/s/work/j-1.runner-job/copy'), home: path.resolve('/s/work/j-1.runner-job/home') };
  assert.equal(box.innerPath(job, job.work), '/work');
  assert.equal(box.innerPath(job, path.join(job.work, 'a', 'b')), '/work/a/b');
  assert.equal(box.innerPath(job, path.join(job.home, 'codex')), '/home/worker/codex');
  assert.throws(() => box.innerPath(job, path.resolve('/s/node.token')), /超出/);
  assert.throws(() => box.innerPath(job, job.work + '-x'), /超出/);
});

test('执行者程序不能挂家目录、状态目录或登录目录', { skip: !linux }, t => {
  const home = temp(t), state = path.join(home, '.vpsc-node');
  const place = (rel) => {
    const file = path.join(home, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '#!/bin/sh\n');
    return file;
  };
  assert.deepEqual(box.programMounts('/bin/sh', state, home).mounts, []);
  assert.deepEqual(box.programMounts(process.execPath, state, home).mounts, []);
  const ok = place('.local/share/claude/versions/2.1/claude');
  assert.deepEqual(box.programMounts(ok, state, home).mounts, ['--ro-bind', path.dirname(ok), path.dirname(ok)]);
  for (const bad of ['claude', '.vpsc-node/tool', '.codex/bin/codex', '.config/x/tool', '.local/share/opencode/bin/opencode'])
    assert.throws(() => box.programMounts(place(bad), state, home), /不安全/, bad);
});

test('OpenCode 在 Linux 沙箱里不带 --standalone，已装好的插件依赖只读挂进去', t => {
  const { argsFor } = require('../../local/node-executor.js');
  const spec = { executor: 'opencode', mode: 'write', model: '', effort: '' };
  const args = argsFor(spec, { verify: [] }, '/work', 'p', undefined, { kind: 'bwrap' });
  assert.deepEqual(args, ['run', '--format', 'json', '--', 'p']);
  const home = fs.realpathSync(temp(t)), dir = path.join(home, '.config', 'opencode');
  assert.deepEqual(box.opencodeDeps(home), []);
  fs.mkdirSync(path.join(dir, 'node_modules'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), '{}');
  fs.writeFileSync(path.join(dir, 'opencode.jsonc'), '{}');
  assert.deepEqual(box.opencodeDeps(home), ['node_modules', 'package.json'].flatMap(name =>
    ['--ro-bind', path.join(dir, name), '/home/worker/.config/opencode/' + name]));
});

test('OpenCode 依赖目录是链接时不挂', { skip: !linux }, t => {
  const home = fs.realpathSync(temp(t)), dir = path.join(home, '.config', 'opencode'), other = temp(t);
  fs.mkdirSync(dir, { recursive: true });
  fs.symlinkSync(other, path.join(dir, 'node_modules'));
  assert.deepEqual(box.opencodeDeps(home), []);
});

test('读回登录文件拒绝链接和换成链接的上级目录', { skip: !linux }, t => {
  const dir = temp(t), home = path.join(dir, 'home'), secret = path.join(dir, 'secret');
  fs.mkdirSync(path.join(home, 'codex'), { recursive: true });
  fs.writeFileSync(secret, 'node-token');
  fs.writeFileSync(path.join(home, 'codex', 'auth.json'), '{"a":1}');
  assert.equal(box.readBack(home, path.join(home, 'codex', 'auth.json')).toString(), '{"a":1}');
  fs.rmSync(path.join(home, 'codex', 'auth.json'));
  fs.symlinkSync(secret, path.join(home, 'codex', 'auth.json'));
  assert.throws(() => box.readBack(home, path.join(home, 'codex', 'auth.json')));
  fs.rmSync(path.join(home, 'codex'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'elsewhere'));
  fs.writeFileSync(path.join(dir, 'elsewhere', 'auth.json'), 'x');
  fs.symlinkSync(path.join(dir, 'elsewhere'), path.join(home, 'codex'));
  assert.throws(() => box.readBack(home, path.join(home, 'codex', 'auth.json')), /链接/);
});

test('协议只认 Linux 报 bwrap、Windows 报 account；外部单只放行报了 bwrap 的 Linux 节点', () => {
  const hello = { v: 1, node: 'w', version: '1', concurrency: 1, requiresApproval: true, executors: [], projects: [] };
  proto.checkHello({ ...hello, platform: 'linux', sandboxed: 'bwrap' });
  proto.checkHello({ ...hello, platform: 'win32', sandboxed: 'account' });
  for (const [platform, sandboxed] of [['win32', 'bwrap'], ['linux', 'account'], ['darwin', 'bwrap']])
    assert.throws(() => proto.checkHello({ ...hello, platform, sandboxed }), platform + sandboxed);
  assert.equal(proto.sandboxed({ name: 'w', platform: 'linux', sandboxed: 'bwrap' }), true);
  for (const n of [{ name: 'w', platform: 'linux' }, { name: 'w', platform: 'darwin' }, { name: 'w', platform: '' },
    { name: 'w', platform: 'win32', sandboxed: 'account' }]) {
    assert.equal(proto.sandboxed(n), false, JSON.stringify(n));
    assert.ok(proto.dispatchError({ why: '外部文字' }, n));
  }
  assert.equal(proto.sandboxed({ name: 'vps' }), true);
});

test('Linux 节点沙箱检测通过才报 bwrap；没通过就不报执行者、不接单', async t => {
  const dir = temp(t), node = 'worker1';
  const control = nodes({ dir, jobs: () => [], local: () => ({ name: 'vps' }) });
  await control.register({ action: 'add', name: node });
  const executors = Object.fromEntries(cfg.ids.map(id => [id, { bin: '' }]));
  const checks = Object.fromEntries(cfg.ids.map(id => [id, { installed: true, loggedIn: true }]));
  for (const [isolation, ok, reported, count] of [['bwrap', true, 'bwrap', 4], ['bwrap', false, undefined, 0], ['off', true, undefined, 4]]) {
    // 配置检查只许 Linux 本机写 bwrap，这里绕过检查直接写文件模拟 Linux 节点。
    privateWrite(path.join(dir, 'node.json'), JSON.stringify({ enabled: true, isolation, name: node, concurrency: 1, executors, projects: [] }));
    let probes = 0, result;
    const spec = { id: 'j1', attempt: 1 };
    const worker = agent({ dir, hostPlatform: 'linux', inspect: () => checks,
      inspectBox: async () => { probes++; return ok ? { ok } : { ok, reason: 'bwrap: setting up uid map: Permission denied' }; },
      post: async (route, body) => {
        if (route === 'poll') return { cancel: [], apply: [], jobs: [spec] };
        if (route === 'result') { result = body; return {}; }
        if (route === 'events') return {};
        assert.equal(body.sandboxed, reported); assert.equal(body.executors.length, count);
        // 沙箱节点直接接单；没沙箱（或沙箱坏了）仍要窗口逐单批准
        assert.equal(body.requiresApproval, reported !== 'bwrap');
        return control.handle(node, '/node/hello', body);
      } });
    t.after(() => worker.stop());
    await worker.step();
    assert.equal(probes, isolation === 'bwrap' ? 1 : 0);
    assert.equal(control.list().find(n => n.name === node).sandboxed, reported);
    const deadline = Date.now() + 5000;
    while (worker.running().length && Date.now() < deadline) await new Promise(r => setTimeout(r, 20));
    worker.stop();
    // 这张单没有窗口签名，正常节点也会拒；沙箱坏了的节点要先以沙箱的原因拒。
    if (!ok) assert.match(result?.error || '', /沙箱检测没通过/);
  }
});

test('沙箱节点免窗口签名，但项目、执行者、验收清单照样核对', t => {
  const { accept } = require('../../local/node-approval.js');
  const dir = temp(t);
  const config = { projects: [{ id: 'demo', path: '', executors: ['codex'], verify: ['npm test'] }] };
  const spec = { v: 1, id: 'u1', attempt: 1, project: 'demo', mode: 'write', verify: 'npm test', retries: 0, executor: 'codex', prompt: 'x',
    account: '', model: '', effort: '', title: 't', subdir: '', timeouts: { runMs: 1000, verifyMs: 1000 } };
  assert.equal(accept(dir, null, spec, config, Date.now(), 'linux', { unattended: true }).id, 'demo');
  assert.throws(() => accept(dir, null, spec, config, Date.now(), 'linux'), /没有窗口公钥/);
  assert.throws(() => accept(dir, null, { ...spec, verify: 'rm -rf /' }, config, Date.now(), 'linux', { unattended: true }), /验收命令不在允许清单/);
  assert.throws(() => accept(dir, null, { ...spec, executor: 'agy' }, config, Date.now(), 'linux', { unattended: true }), /未允许这个执行者/);
  assert.throws(() => accept(dir, null, { ...spec, project: 'x' }, config, Date.now(), 'linux', { unattended: true }), /项目未登记/);
});

test('N1 ④ 不在允许清单的验收命令：只放行本机在这个项目里自己认出来的常见测试入口', t => {
  const { accept } = require('../../local/node-approval.js');
  const dir = temp(t), proj = path.join(dir, 'proj');
  fs.mkdirSync(proj);
  fs.writeFileSync(path.join(proj, 'package.json'), JSON.stringify({ scripts: { test: 'node --test', deploy: 'x' } }));
  fs.writeFileSync(path.join(proj, 'CLAUDE.md'), '`./wipe.sh check` 自检\n');
  const config = { projects: [{ id: 'demo', path: proj, executors: ['codex'], verify: [] }] };
  const spec = { v: 1, id: 'u2', attempt: 1, project: 'demo', mode: 'write', verify: 'npm test', retries: 0, executor: 'codex', prompt: 'x',
    account: '', model: '', effort: '', title: 't', subdir: '', timeouts: { runMs: 1000, verifyMs: 1000 } };
  const run = verify => accept(dir, null, { ...spec, verify }, config, Date.now(), 'linux', { unattended: true });
  assert.equal(run('npm test').id, 'demo');
  assert.throws(() => run('./wipe.sh check'), /验收命令不在允许清单/, '文档里写的任意命令不放行');
  assert.throws(() => run('cargo test'), /验收命令不在允许清单/, '常见入口但这个项目里没有');
  assert.throws(() => run('npm run deploy'), /验收命令不在允许清单/);
});

test('命令行导入登记文件、登记项目和执行者', async t => {
  const { main } = require('../../local/node-cli.js');
  const { fixture } = require('./helpers/home-node.js');
  const a = fixture(t), dir = path.join(a.temp, 'worker-state'), file = path.join(a.temp, 'join.json');
  const lines = [], cli = (...args) => main([...args, '--dir', dir], s => lines.push(s));
  fs.writeFileSync(file, JSON.stringify({ v: 1, name: 'flow-worker-01', token: 'ab'.repeat(32) }));
  await cli('join', file);
  await assert.rejects(cli('join', file), /已经登记过/);
  let c = cfg.read(dir);
  assert.equal(c.name, 'flow-worker-01'); assert.equal(c.enabled, true);
  assert.equal(c.isolation, linux ? 'bwrap' : 'off');
  assert.equal(fs.readFileSync(path.join(dir, 'node.token'), 'utf8').trim(), 'ab'.repeat(32));
  await cli('executor', 'codex', a.config.executors.codex.bin);
  await assert.rejects(cli('executor', 'grok', '/x'), /执行者只能是/);
  await cli('project', 'add', 'demo', a.root, '--verify', 'node check.js', '--executors', 'codex', '--ignored', 'bank/**');
  c = cfg.read(dir);
  assert.deepEqual(c.projects.map(p => [p.id, p.verify, p.executors, p.copyIgnored]), [['demo', ['node check.js'], ['codex'], ['bank/**']]]);
  // 包住状态目录的上级不能登记成项目
  await assert.rejects(cli('project', 'add', 'bad', a.temp), /重叠|git/);
  await cli('project', 'rm', 'demo');
  assert.deepEqual(cfg.read(dir).projects, []);
  await cli('disable');
  assert.equal(cfg.read(dir).enabled, false);
  lines.length = 0; await cli('show');
  assert.ok(!lines.join('').includes('ab'.repeat(32)), 'show 不能打出令牌');
});

test('真跑整单：Linux 沙箱里改文件、断网验收、交回补丁', { skip: sandboxSkip }, async t => {
  const { fixture } = require('./helpers/home-node.js');
  const { runJob } = require('../../local/node-work.js');
  const a = fixture(t);
  // 执行者程序不能放在状态目录的上级：挪到单独目录
  const tools = fs.mkdtempSync(path.join(os.tmpdir(), 'linuxbox-tools-'));
  t.after(() => fs.rmSync(tools, { recursive: true, force: true }));
  const bin = path.join(tools, 'codex.js');
  fs.copyFileSync(a.config.executors.codex.bin, bin);
  // 当单登录文件用假的 Codex 目录，别读到跑测试账户的真登录
  const codexHome = path.join(tools, 'codex-home');
  fs.mkdirSync(codexHome); fs.writeFileSync(path.join(codexHome, 'auth.json'), JSON.stringify({ tokens: { access_token: 'fake-secret-123456' } }));
  const saved = process.env.CODEX_HOME; process.env.CODEX_HOME = codexHome;
  t.after(() => { if (saved === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = saved; });
  const config = { ...a.config, executors: { ...a.config.executors, codex: { bin } } };
  const result = await runJob({ dir: a.dir, spec: a.spec, project: a.project, config, bwrapMode: true });
  assert.equal(result.status, 'ok', result.error);
  assert.equal(result.answer, '执行完成');
  assert.deepEqual(result.verifies.map(v => v.code), [0]);
  assert.ok(result.files.some(f => f.path === 'output.txt'));
  assert.ok(!Buffer.from(result.patch, 'base64').includes('fake-secret-123456'));
  assert.deepEqual(fs.readdirSync(path.join(a.dir, 'work')), [], '当单目录要清掉');
});

test('真跑：执行者看得到副本和当单家目录、看不到节点状态；验收断网且没有家目录', { skip: sandboxSkip }, async t => {
  const state = temp(t), jobDir = path.join(state, 'work', 'j-1.runner-job');
  const work = path.join(jobDir, 'copy'), home = path.join(jobDir, 'home');
  fs.mkdirSync(work, { recursive: true }); fs.mkdirSync(home);
  fs.writeFileSync(path.join(state, 'node.token'), 'secret-token');
  fs.writeFileSync(path.join(work, 'a.txt'), 'hello\n');
  fs.writeFileSync(path.join(home, 'login'), 'login-file\n');
  assert.equal((await box.probe()).ok, true);
  const job = await box.prepare({ state, executor: 'codex', jobDir, work, home, read: false, sensitive: () => false, vars: { CODEX_HOME: path.join(home, 'codex') } });
  const sh = async (script, verify) => {
    const r = await run('/bin/sh', ['-c', script], { cwd: work, box: verify ? { ...job, verify: true } : job, timeout: 20000 });
    return { code: r.code, out: r.stdout.toString().trim(), err: r.stderr.toString() };
  };
  let r = await sh('pwd; cat a.txt; cat ~/login; echo $CODEX_HOME; id -un; echo x > b.txt; test ! -e ' + JSON.stringify(path.join(state, 'node.token')) + ' && echo hidden; echo ${HTTPS_PROXY%:*}');
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.out.split('\n'), ['/work', 'hello', 'login-file', '/home/worker/codex', 'worker', 'hidden', 'http://127.0.0.1']);
  assert.equal(fs.readFileSync(path.join(work, 'b.txt'), 'utf8'), 'x\n');
  r = await sh('test -e ~/login && echo seen; echo ${HTTPS_PROXY:-none}; cat a.txt', true);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.out.split('\n'), ['none', 'hello']);
  // 只读单的副本只读挂
  const ro = await box.prepare({ state, executor: 'codex', jobDir, work, home, read: true, sensitive: () => false, vars: {} });
  const w = await run('/bin/sh', ['-c', 'echo y > c.txt'], { cwd: work, box: ro, timeout: 20000 });
  assert.notEqual(w.code, 0);
  assert.equal(fs.existsSync(path.join(work, 'c.txt')), false);
});
