'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const cp = require('node:child_process');
const { EventEmitter, once } = require('node:events');
const { PassThrough } = require('node:stream');
const { verifySignature } = require('../release-manifest.js');
const manifest = require('../plugin-manifest.js');
const { LOCK, createRegistry, workflow, verifierResult } = require('../plugins.js');
const sandbox = require('../plugin-sandbox.js');
const { packPlugin, stageBuiltins } = require('../../tools/publish-plugin.js');
const tools = require('../../local/media-tools.js');
const core = require('../flow-verify.js');
const { testWindow } = require('./fixtures/window.js');

const { privateKey: signKey, publicKey } = crypto.generateKeyPairSync('ed25519');
const pubkey = publicKey.export({ type: 'spki', format: 'pem' });
const sign = (m, text = manifest.signedText) => ({ ...m, sig: crypto.sign(null, Buffer.from(text(m)), signKey).toString('base64') });
const permissions = { fs: 'none', net: [], secrets: [] };
const source = "require('fs').writeSync(1, '{}')";
const descriptor = (code, fields) => ({
  v: 1, kind: 'plugin', id: 'test.example', name: '示例', version: '1.0.0', entry: 'index.js',
  runtime: 'sandbox', type: 'signal', permissions, platforms: ['win32', 'linux'], minApp: '1.2.9',
  files: [{ path: 'index.js', size: Buffer.byteLength(code), sha256: manifest.sha256(code) }], ...fields,
});
function save(dir, name, data) {
  const file = path.join(dir, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data));
}
function fixture(t) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'loop-plugins-')));
  const dataDir = path.join(tmp, 'data'), remote = path.join(tmp, 'app', 'remote'), builtinDir = path.join(remote, 'plugins');
  fs.mkdirSync(dataDir);
  stageBuiltins(remote, '1.2.33', { signKey, pubkey });
  const init = (options = {}) => createRegistry({ dataDir, builtinDir, pubkey, appVersion: '1.2.33', platform: 'linux', ...options });
  const registry = init();
  const install = (fields = {}, code = source) => {
    const m = sign(descriptor(code, fields)), dir = path.join(dataDir, 'plugins', m.id, m.version);
    save(dir, 'index.js', code);
    save(dir, 'plugin.json', m);
    return { dir, m, enable: () => registry.setEnabled(m.id, m.version, true) };
  };
  const flows = [];
  function flow(edition) {
    const f = require('../flow.js')({ HOME: tmp, CONF_DIR: dataDir, plugins: registry, edition, localControl: edition === 'loop' },
      { noTimers: true, offlineExecutors: true });
    flows.push(f);
    return f;
  }
  t.after(() => {
    for (const f of flows) f._t.saveNow();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 4 });
  });
  return { tmp, dataDir, remote, builtinDir, init, registry, flow, install };
}

test('发行签名分用途，工具仍接受原清单，拼上另一套全部字段、换 kind 也不能冒用', () => {
  const tool = { v: 1, tool: 'git', platform: 'win32-x64', version: '1.0.0',
    files: [{ name: 'MinGit.zip', gz: 'git/MinGit.zip.gz', gzSize: 10, size: 13, sha256: '1'.repeat(64) }] };
  const options = { tool: 'git', platform: tool.platform };
  const goodTool = sign(tool, tools.signedText), plugin = sign(descriptor(source));
  assert.equal(tools.signedText(goodTool), JSON.stringify(['loop-tool-1', 'git', 'win32-x64', '1.0.0', '', '',
    [['MinGit.zip', 'git/MinGit.zip.gz', '1'.repeat(64), 13, 10]]]));
  assert.equal(tools.verifyToolManifest(goodTool, pubkey, options), goodTool);
  assert.equal(manifest.verifyPluginManifest(plugin, pubkey), plugin);
  assert.throws(() => manifest.verifyPluginManifest(goodTool, pubkey), /类型/);
  assert.throws(() => tools.verifyToolManifest(plugin, pubkey, options), /清单/);
  const both = { ...tool, ...plugin, files: [{ ...tool.files[0], ...plugin.files[0] }] };
  const signedTool = sign({ ...both, kind: 'tool' }, tools.signedText);
  assert.equal(tools.verifyToolManifest(signedTool, pubkey, options), signedTool);
  assert.throws(() => tools.verifyToolManifest({ ...signedTool, kind: 'plugin' }, pubkey, options), /签名/);
  assert.throws(() => manifest.verifyPluginManifest({ ...signedTool, kind: 'plugin' }, pubkey), /验签/);
  const signedPlugin = sign(both);
  assert.throws(() => tools.verifyToolManifest({ ...signedPlugin, kind: 'tool' }, pubkey, options), /签名/);
  assert.equal(verifySignature('tool', signedPlugin, pubkey), false);
  assert.equal(verifySignature('plugin', signedTool, pubkey), false);
  assert.equal(verifySignature('plugin', { ...signedTool, kind: 'plugin' }, pubkey), false);
  assert.equal(verifySignature('other', signedPlugin, pubkey), false);
});

test('发布工具按原始字节签名并复验，目录外文件、内置入口与不配套的公钥拒签', t => {
  const { tmp, builtinDir } = fixture(t);
  const dir = path.join(tmp, 'draft'), draft = descriptor(source, { files: [{ path: 'index.js' }, { path: 'lib/extra.js' }] });
  save(dir, 'index.js', source);
  save(dir, 'lib/extra.js', '// 中文\r\n');
  save(dir, 'plugin.json', draft);
  const { m, files } = packPlugin(dir, { signKey, pubkey });
  assert.deepEqual([...files.keys()], ['index.js', 'lib/extra.js', 'plugin.json']);
  assert.equal(m.files[1].size, Buffer.byteLength('// 中文\r\n'));
  assert.deepEqual(manifest.readManifest(dir), draft);
  assert.deepEqual(manifest.verifyPluginManifest(JSON.parse(files.get('plugin.json')), pubkey), m);
  assert.throws(() => packPlugin(dir, { signKey, pubkey: crypto.generateKeyPairSync('ed25519').publicKey }), /验签/);
  assert.throws(() => packPlugin(path.join(builtinDir, LOCK), { signKey, pubkey }), /运行方式/);
  for (const name of ['../index.js', '/index.js', 'a\\index.js', 'x//y', 'a/CON.js', 'Plugin.JSON', 'C:/a']) {
    save(dir, 'plugin.json', { ...draft, files: [{ path: name }] });
    assert.throws(() => packPlugin(dir, { signKey, pubkey }), /路径/);
  }
});

test('拒绝无签名、篡改、错误平台或版本、越权、伪装内置与缺失入口，列表保留具体原因', async t => {
  const { registry, install, init, dataDir } = fixture(t);
  const { m, dir, enable } = install();
  const row = () => registry.list().find(r => r.id === m.id);
  assert.equal(row().reason, '');
  assert.equal(init({ appVersion: '1.2.8' }).list().find(r => r.id === m.id).enabled, false);
  const invalid = [
    [{ ...m, sig: undefined }, /未签名/], [{ ...m, sig: m.sig + '*' }, /验签/],
    [{ ...m, name: '篡改' }, /验签/], [{ ...m, permissions: { ...permissions, net: ['extra.test:443'] } }, /验签/],
    [sign({ ...m, minApp: '1.10.0' }), /应用版本不够/], [sign({ ...m, platforms: ['win32'] }), /平台不符/],
    [sign({ ...m, type: 'verifier', permissions: { ...permissions, net: ['example.com:443'] } }), /验证器不许联网/],
    [sign({ ...m, permissions: { ...permissions, fs: 'workdir-read' } }), /不许读项目/],
    [sign({ ...m, permissions: { ...permissions, exec: true } }), /权限/],
    [sign({ ...m, permissions: { ...permissions, net: ['*.example.com:993'] } }), /权限/],
    [sign({ ...m, permissions: { ...permissions, net: ['mail.example.com:65536'] } }), /权限/],
    [sign({ ...m, entry: 'other.js' }), /入口/], [sign({ ...m, version: '1.2.3' }), /目录不符/],
    [sign({ ...m, runtime: 'builtin' }), /安装位置/],
    [sign({ ...m, files: m.files.concat({ ...m.files[0], path: 'INDEX.js' }) }), /文件清单/],
    [sign({ ...m, files: [{ ...m.files[0], path: '../a' }] }), /路径/],
    ['{', /JSON/],
  ];
  for (const [bad, reason] of invalid) {
    save(dir, 'plugin.json', bad);
    const p = row();
    assert.match(p.reason, reason);
    assert.equal(p.enabled, false);
    assert.throws(enable, /不可用/);
  }
  save(dir, 'plugin.json', m);
  enable();
  save(dir, 'index.js', source.replace('{}', '[]'));
  assert.match(row().reason, /哈希/);
  assert.equal(row().signed, true);
  assert.equal(row().enabled, false);
  await assert.rejects(registry.run(m.id, {}), /校验/);
  save(dir, 'index.js', source + ' ');
  assert.match(row().reason, /大小|哈希/);
  const reserved = install({ id: LOCK });
  assert.match(registry.list().find(p => p.id === LOCK && p.runtime === 'sandbox').reason, /覆盖/);
  assert.ok(reserved.dir.startsWith(dataDir));
});

test('文件与目录链接、清单外的内置模块均不会加载', t => {
  const { registry, builtinDir, install, tmp } = fixture(t);
  const { dir, m } = install();
  const nested = path.join(tmp, 'hidden');
  save(nested, 'src', source);
  fs.symlinkSync(nested, path.join(dir, 'lib'), process.platform === 'win32' ? 'junction' : 'dir');
  save(dir, 'plugin.json', sign({ ...m, files: [...m.files, { ...m.files[0], path: 'lib/src' }] }));
  assert.match(registry.list().find(r => r.id === m.id).reason, /链接/);
  const code = "module.exports = () => require('./extra.js')";
  const b = descriptor(code, { runtime: 'builtin' });
  save(path.join(builtinDir, b.id), 'index.js', code);
  save(path.join(builtinDir, b.id), 'extra.js', 'module.exports = { run: () => ({}) }');
  save(path.join(builtinDir, b.id), 'plugin.json', sign(b));
  assert.match(registry.list().find(r => r.runtime === 'builtin' && r.id === m.id).reason, /入口加载失败/);
});

test('开关持久化，内置默认启用，独立插件只启用指定版本，重读失效内置时无回退', async t => {
  const { registry, init, install, builtinDir } = fixture(t);
  const one = install({ type: 'verifier' }), two = install({ type: 'verifier', version: '1.1.0' });
  assert.deepEqual(registry.verifiers(), [LOCK]);
  one.enable();
  assert.deepEqual(init().verifiers(), [LOCK, one.m.id]);
  two.enable();
  const enabled = () => init().list().filter(r => r.enabled).map(r => r.id + '@' + r.version);
  assert.throws(() => registry.setEnabled(one.m.id, one.m.version, false), /版本/);
  assert.deepEqual(enabled(), [LOCK + '@1.0.0', two.m.id + '@1.1.0']);
  registry.setEnabled(LOCK, '1.0.0', false);
  assert.deepEqual(enabled(), [two.m.id + '@1.1.0']);
  registry.setEnabled(two.m.id, two.m.version, false);
  assert.deepEqual(enabled(), []);
  registry.setEnabled(LOCK, '1.0.0', true);
  const dir = path.join(builtinDir, LOCK), original = manifest.readManifest(dir);
  save(dir, 'plugin.json', { ...original, sig: undefined });
  assert.match(registry.list()[0].reason, /未签名/);
  assert.equal(registry.testLock(), undefined);
  assert.deepEqual(workflow(registry).paths(['../invalid']), []);
  await assert.rejects(registry.run(LOCK, {}), /校验/);
  save(dir, 'plugin.json', original);
  save(dir, 'index.js', 'throw Error()');
  assert.match(registry.list()[0].reason, /哈希/);
  assert.deepEqual(registry.verifiers(), []);
});

test('签名后的 loop.test-lock 与执行机逐字一致，保留路径归一、HEAD、改名删除、基线和长输出', async t => {
  const { registry } = fixture(t);
  const w = workflow(registry);
  for (const input of [[], ['a', 'a/', 'a/b'], ['./', '测试//用例.js']]) assert.deepEqual(w.paths(input), core.lockPaths(input));
  for (const input of ['a', ['a/../b'], ['/x'], ['C:/x'], ['a\\b'], Array(21).fill('a')]) {
    assert.throws(() => w.paths(input), e => {
      assert.throws(() => core.lockPaths(input), { message: e.message });
      return true;
    });
  }
  const seen = [];
  assert.equal(await w.missingLock(['.', 'tests', 'x'], async ref => { seen.push(ref); return ref !== 'HEAD:tests'; }), 'tests');
  assert.deepEqual(seen, ['HEAD:', 'HEAD:tests']);
  const job = { id: 'a', lock: ['tests', 'a.test.js'], verify: 'npm test', verifyBase: { code: 1, fails: ['旧例'] } };
  for (const files of [
    [], [{ path: 'tests-old/a' }], [{ st: 'D', path: 'a.test.js' }],
    [{ st: 'R', from: 'tests/old', path: 'tests/new' }, { st: 'M', path: 'a.test.js' }],
    [{ st: 'C', from: 'tests/original', path: 'src/copy' }], [{ st: 'A', path: 'tests/' + 'x'.repeat(6200) }],
  ]) {
    const expected = core.lockResult(job.lock, files, job.verifyBase), actual = await w.check(w.applicable(job), job, files, '/repo');
    if (actual) { assert.ok(Number.isInteger(actual.at)); actual.at = expected.at; }
    assert.deepEqual(actual, expected);
    assert.deepEqual(w.lockedFiles(job, files), core.lockedFiles(job.lock, files));
  }
  assert.deepEqual(w.applicable(job, true), []);
  assert.deepEqual(w.effective(job), job.lock);
  registry.setEnabled(LOCK, '1.0.0', false);
  assert.equal(w.effective(job), undefined);
  assert.deepEqual(w.applicable(job), []);
  assert.deepEqual(w.lockedFiles(job, [{ path: 'tests/case' }]), []);
  assert.equal(await w.missingLock(['missing'], async () => false), '');
  assert.throws(() => verifierResult({ ok: true, failures: [{ file: 'a', why: '失败' }], summary: '' }), /格式/);
});

test('VPS 与回环同一接口，只有窗口签过的插件、版本和动作能写，手机只读', async t => {
  for (const edition of ['personal', 'product', 'loop']) {
    assert.equal(require('../features.js').enabled(edition).plugins, true);
    const { flow, dataDir, registry } = fixture(t);
    const signWindow = testWindow(dataDir), f = flow(edition);
    const route = '/flow/plugins', signed = '/flow/window-action';
    const call = (p, actor, body) => f.handle(p, body ? 'POST' : 'GET', new URLSearchParams(), () => body, actor);
    const off = { action: 'plugin-disable', id: LOCK, version: '1.0.0' };
    const [status, page] = await call(route, 'console');
    assert.equal(status, 200);
    assert.deepEqual(page.list, registry.list());
    assert.equal(page.list[0].enabled, true);
    for (const actor of ['client', 'console', 'relay', 'mcp', 'phone']) {
      assert.equal((await call(route, actor, off))[0], 403, actor);
    }
    assert.equal((await call(route, 'relay'))[0], 200);
    if (edition === 'loop') {
      const [code, mobile] = await call(route, 'phone');
      assert.equal(code, 200, mobile.error);
      assert.equal(mobile.list[0].id, LOCK);
      assert.equal((await call(signed, 'phone', signWindow(off)))[0], 403);
    }
    for (const field of [{ action: 'plugin-enable' }, { version: '1.1.0' }, { id: 'test.example' }]) {
      assert.equal((await call(signed, 'client', { ...signWindow(off), ...field }))[0], 403);
    }
    assert.equal(registry.list()[0].enabled, true);
    const request = signWindow(off);
    const [code, result] = await call(signed, 'client', request);
    assert.equal(code, 200, result.error);
    assert.equal(result.list[0].enabled, false);
    assert.equal((await call(signed, 'client', request))[0], 403);
    assert.equal((await call(signed, 'console', signWindow({ ...off, action: 'plugin-enable' })))[0], 200);
    const { checkKeyWrite } = require('../window-proof.js');
    assert.throws(() => checkKeyWrite(dataDir, dataDir, 'plugin-state.json'), /插件/);
    assert.throws(() => checkKeyWrite(dataDir, path.join(dataDir, 'plugins', 'test'), 'plugin.json'), /插件/);
    assert.throws(() => checkKeyWrite(dataDir, path.join(dataDir, '.plugin-random', 'code'), 'index.js'), /插件/);
    assert.throws(() => checkKeyWrite(dataDir, path.resolve(__dirname, '..'), 'plugin-release.json'), /插件/);
    assert.doesNotThrow(() => checkKeyWrite(dataDir, path.join(dataDir, 'project', 'plugins'), 'index.js'));
  }
});

test('执行机不带插件代码，派单按当前开关下发锁路径和计算风险', t => {
  const worker = require('../node-code.js').workerFiles();
  assert.equal(worker.some(f => /\/plugins?[./-]/.test(f)), false);
  assert.ok(worker.includes('remote/flow-verify.js'));
  const { registry, flow, tmp } = fixture(t);
  const f = flow('personal');
  const job = { id: 'j', executor: 'codex', cwd: tmp, prompt: '做', title: '做', mode: 'write', role: 'job', model: 'demo',
    opt: [], lock: ['tests'], files: [{ st: 'R', from: 'tests/a', path: 'other' }] };
  assert.deepEqual(f._t.makeSpec(job, [], true).lock, job.lock);
  assert.ok(f._t.assess(job).includes('改了锁定的验收文件：tests/a'));
  registry.setEnabled(LOCK, '1.0.0', false);
  assert.equal('lock' in f._t.makeSpec(job, [], true), false);
  assert.doesNotMatch(f._t.assess(job).join(' '), /锁定/);
});

test('VPS 用真实签名清单跑验收，启用时先拦改锁，停用后照常跑主命令', async t => {
  if (process.platform !== 'linux') return;
  for (const on of [true, false]) {
    const { registry } = fixture(t);
    registry.setEnabled(LOCK, '1.0.0', on);
    const { f, post, list, cwd, finished } = require('./helpers/vps-run.js').fixture(t, '改锁定文件',
      { modules: { './plugins.js': { workflow: () => workflow(registry) } } });
    f.cfg().verify[cwd] = 'fixture-check';
    const [code, result] = await post('jobs', { cwd, executor: 'cursor', model: 'manual', prompt: '改代码',
      mode: 'write', lock: ['text'], pre_review: false, retries: 0 });
    assert.equal(code, 200, result.error);
    await finished;
    const j = list[0];
    if (on) {
      assert.equal(j.verifyResult.out, '不许改验收文件 text，改回原样，改代码让它通过');
      assert.equal(j.verifyResult.locked, true);
      assert.doesNotMatch(j.log, /\] 验收：fixture-check/);
    } else {
      assert.equal(j.lock, undefined);
      assert.match(j.log, /\] 验收：fixture-check/);
      assert.equal(j.verifyResult.code, 0);
    }
  }
});

test('其他验证器打回后还原文件，只跑红线的最后一轮不沿用上轮的失败', async t => {
  const { registry, builtinDir } = fixture(t);
  const id = 'check.retry', dir = path.join(builtinDir, id);
  const code = `module.exports = () => ({ verify: ({ files }) => ({
    ok: !files.some(f => f.path === 'text'), failures: [], summary: '请还原 text'
  }) })`;
  save(dir, 'index.js', code);
  save(dir, 'plugin.json', sign(descriptor(code, { id, runtime: 'builtin', type: 'verifier' })));
  const w = workflow(registry), job = { id: 'retry' }, ids = w.applicable(job);
  assert.deepEqual(ids, [id]);
  const locked = { ...job, lock: ['text'] };
  const resultWithLock = await w.check(w.applicable(locked), locked, [{ path: 'text' }], '');
  assert.equal(resultWithLock.locked, true, '其他验证器的编号排在前面也不能抢先覆盖锁定失败');
  assert.equal(resultWithLock.out, core.lockResult(locked.lock, [{ path: 'text' }]).out);
  assert.equal((await w.check(ids, job, [{ path: 'text' }], '')).verifier, id);
  assert.equal(await w.check(ids, job, [], ''), undefined);
  if (process.platform !== 'linux') return t.diagnostic('VPS 真实派单与红线验收在 Linux 上追加验证');
  const { post, list, cwd, finished, prompts } = require('./helpers/vps-run.js').fixture(t, '改回锁定文件',
    { modules: { './plugins.js': { workflow: () => w } } });
  save(cwd, '.vpsc/redlines.json', { version: 1,
    rules: [{ id: 'core', title: '核心', keywords: ['改代码'], verify: ['fixture-check'] }] });
  const [status, result] = await post('jobs', { cwd, executor: 'cursor', model: 'manual', prompt: '改代码',
    mode: 'write', pre_review: false, retries: 1 });
  assert.equal(status, 200, result.error);
  await finished;
  const [j] = list;
  assert.equal(j.round, 2, j.log);
  assert.match(prompts[1], /请还原 text/);
  assert.equal(j.status, 'done', j.log);
  assert.equal(j.verifyResult, null);
  assert.equal(core.passed(j), true);
});

test('两版设置共用插件列表，展示签名失败原因，关锁先提示且取消不写，手机无写入口', async () => {
  let change, submit = 0, confirm = false;
  const panel = { addEventListener: (key, cb) => { assert.equal(key, 'change'); change = cb; } };
  const state = { window: {}, document: { getElementById: id => id === 'plugin-panel' && panel },
    esc: x => x.replaceAll('<', '&lt;'), friendlyErr: e => e.message, toast: assert.fail,
    ask: async (_, opts) => { assert.match(opts.text, /不再检查锁定的测试文件/); return confirm; },
    vps: async (route, opts) => {
      assert.equal(route, '/flow/plugins');
      if (opts) {
        assert.equal(opts.method, 'POST');
        assert.deepEqual({ ...opts.body }, { action: 'plugin-disable', id: LOCK, version: '1.0.0' });
        submit++;
      }
      return { list: [{ id: LOCK, name: '验收测试锁', version: '1.0.0', enabled: !submit, signed: true, type: 'verifier', runtime: 'builtin' },
        { id: 'bad', name: '<script>', reason: '文件哈希不符', signed: true, type: 'signal' }] };
    } };
  vm.runInNewContext(fs.readFileSync(require.resolve('../../local/public/plugins.js'), 'utf8'), state);
  await state.window.pluginSettings.load();
  assert.match(panel.innerHTML, /1\.0\.0 · 验证器 · 签名有效/);
  assert.match(panel.innerHTML, /无法加载：文件哈希不符/);
  assert.doesNotMatch(panel.innerHTML, /<script>/);
  const click = n => change({ target: { dataset: { plugin: n }, checked: false } });
  await click(0);
  assert.equal(submit, 0);
  assert.match(panel.innerHTML, / checked/);
  confirm = true;
  await click(0);
  assert.equal(submit, 1);
  assert.match(panel.innerHTML, /当前不检查锁定/);
  state.window.LoopPhone = true;
  await state.window.pluginSettings.load();
  assert.equal(panel.innerHTML.match(/ disabled/g).length, 2);
  await click(0);
  await click(1);
  assert.equal(submit, 1);
  // 页面停留期间文件被替换。写失败后重读，不能继续显示已通过校验的旧状态。
  state.window.LoopPhone = false;
  state.toast = msg => assert.match(msg, /已变更/);
  state.vps = async (_p, opts) => {
    if (opts) throw Error('清单已变更');
    return { list: [{ id: LOCK, type: 'verifier', name: '验收测试锁', runtime: 'builtin', reason: '插件清单验签失败' }] };
  };
  await change({ target: { dataset: { plugin: 0 }, checked: true } });
  assert.match(panel.innerHTML, /无法加载：插件清单验签失败/);
});

test('只为准确列出的主机和端口解析地址，复用执行者的公网检查', async t => {
  assert.deepEqual(require('../plugin-channel.js'), {});
  assert.equal(globalThis.loopConnect, undefined);
  const allowed = ['Example.COM:993'];
  let calls = 0;
  const resolve = target => { calls++; return target; };
  for (const bad of ['example.com:80', 'foo.example.com:993', 'example.com:993@evil.test:993', '127.0.0.1:993']) {
    assert.throws(() => sandbox.allowedTarget(allowed, bad, resolve), /网络权限/);
  }
  assert.equal(calls, 0);
  assert.equal(sandbox.allowedTarget(allowed, 'example.com:993', resolve), 'example.com:993');
  t.mock.method(os, 'networkInterfaces', () => ({}));
  await assert.rejects(sandbox.allowedTarget(['127.0.0.1:993'], '127.0.0.1:993'), /只允许公网/);
});

function hasBox() {
  if (process.platform !== 'linux') return false;
  return ['outer', 'private'].some(mode => {
    const [cmd, args] = require('../sandbox.js').boxCommand(mode, [], '/', '/bin/true', []);
    return cp.spawnSync(cmd, args, { timeout: 5000, stdio: 'ignore' }).status === 0;
  });
}
const boxAvailable = hasBox();
if (process.platform === 'linux') test('两种隔离都不可用时只探测沙箱，不启动入口或传入密钥', async t => {
  const { registry, install, dataDir } = fixture(t);
  const { m, enable } = install({ permissions: { ...permissions, secrets: ['mailKey'] } });
  enable();
  const probes = [];
  t.mock.method(cp, 'execFile', (cmd, args, opts, done) => {
    probes.push([path.basename(cmd), args.at(-1)]);
    done(Error('隔离环境禁止创建新的命名空间'));
  });
  const start = t.mock.method(cp, 'spawn', () => assert.fail('探测失败后不应启动插件'));
  await assert.rejects(registry.run(m.id, {}, { secrets: { mailKey: 'private' } }), /插件沙箱不可用/);
  assert.deepEqual(probes, [['unshare', '/bin/true'], ['bwrap', '/bin/true']]);
  assert.equal(start.mock.callCount(), 0);
  assert.equal(fs.readdirSync(dataDir).some(name => name.startsWith('.plugin-')), false);
});

if (process.platform === 'linux') test('备用隔离通过后只启动一次，输入管道先断开也保留入口失败原因，未写完不能算成功', async t => {
  const { registry, install } = fixture(t);
  const { m, enable } = install();
  enable();
  t.mock.method(cp, 'execFile', (cmd, args, opts, done) => {
    assert.equal(args.at(-1), '/bin/true');
    done(cmd.endsWith('/unshare') ? Error('不可用') : null);
  });
  let exitCode = 1;
  const start = t.mock.method(cp, 'spawn', (cmd, args) => {
    assert.equal(path.basename(cmd), 'bwrap');
    assert.ok(args.includes('--unshare-net'));
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    });
    process.nextTick(() => {
      child.stdin.emit('error', Object.assign(Error('broken pipe'), { code: 'EPIPE' }));
      child.stdout.end('{}');
      child.stderr.end();
      child.emit('close', exitCode);
    });
    return child;
  });
  await assert.rejects(registry.run(m.id, {}), /沙箱或入口运行失败/);
  assert.equal(start.mock.callCount(), 1);
  exitCode = 0;
  await assert.rejects(registry.run(m.id, {}), /输入失败/);
  assert.equal(start.mock.callCount(), 2);
});

test('沙箱内死循环到时结束，临时目录收回，隔离不可用时绝不裸跑', async t => {
  const { registry, install, dataDir } = fixture(t);
  const { m, enable } = install({}, boxAvailable ? 'for (;;) {}' : source);
  enable();
  const start = Date.now();
  await assert.rejects(registry.run(m.id, {}, { timeoutMs: boxAvailable ? 800 : 10000 }),
    boxAvailable ? /运行超时/ : /沙箱|低权限账户/);
  if (boxAvailable) assert.ok(Date.now() - start >= 750 && Date.now() - start < 15000);
  assert.equal(fs.readdirSync(dataDir).some(name => name.startsWith('.plugin-')), false);
});

test('Linux 实跑网络沙箱，未声明主机和端口、裸连、读项目均失败，只传允许的密钥', async t => {
  if (!boxAvailable) return t.diagnostic('环境没有可用的 unshare + bwrap，已单独验证隔离不可用时拒绝执行');
  const { registry, install, tmp } = fixture(t);
  const project = path.join(tmp, 'project'), filename = path.join(project, 'private');
  save(project, 'private', 'only-project');
  const code = `
    const fs = require('node:fs'), net = require('node:net');
    process.stdin.once('data', async input => {
      const req = JSON.parse(input);
      const result = { cwd: req.cwd, secrets: req.secrets, file: false, inherited: process.env.PLUGIN_TEST_PRIVATE };
      try { result.file = fs.existsSync(req.path); }
      catch (e) { if (e.code !== 'ERR_ACCESS_DENIED') throw e; }
      for (const host of ['evil.invalid:993', '1.1.1.1:443']) {
        try { await loopConnect(host); result[host] = true; }
        catch (e) { result[host] = e.message; }
      }
      result.direct = await new Promise(resolve => {
        const s = net.connect(12345, '127.0.0.1', () => { s.destroy(); resolve(true); });
        s.on('error', () => resolve(false));
      });
      const s = await loopConnect('1.1.1.1:993');
      s.once('data', data => {
        result.reply = data.toString();
        s.destroy();
        process.stdout.write(JSON.stringify(result));
      });
      s.write('hello');
    });`;
  const { m, enable } = install({ permissions: { ...permissions, net: ['1.1.1.1:993'], secrets: ['mailKey'] } }, code);
  enable();
  const dialled = [];
  // 只替代最后一步公网拨号。权限匹配、管道传输、独立网络空间和插件程序均实跑。
  t.mock.method(os, 'networkInterfaces', () => ({}));
  t.mock.method(net, 'connect', target => {
    dialled.push(target);
    const stream = new PassThrough();
    process.nextTick(() => stream.emit('connect'));
    return stream;
  });
  const old = process.env.PLUGIN_TEST_PRIVATE;
  process.env.PLUGIN_TEST_PRIVATE = 'private';
  t.after(() => { if (old === undefined) delete process.env.PLUGIN_TEST_PRIVATE; else process.env.PLUGIN_TEST_PRIVATE = old; });
  const result = await registry.run(m.id, { cwd: project, path: filename, secrets: { bypass: 'no' } },
    { secrets: { mailKey: 'allowed', other: 'forbidden' }, timeoutMs: 10000 });
  assert.deepEqual(result, { cwd: '', secrets: { mailKey: 'allowed' }, file: false, direct: false, reply: 'hello',
    'evil.invalid:993': '不允许连接该主机或端口', '1.1.1.1:443': '不允许连接该主机或端口' });
  assert.deepEqual(dialled, [{ host: '1.1.1.1', port: 993 }]);
});

test('Linux 实跑验证器仅映射只读工作副本和约定字段，不挂入清单外文件或原目录', async t => {
  if (!boxAvailable) return t.diagnostic('非 Linux 或没有可用的 bwrap');
  const { registry, install, tmp } = fixture(t);
  const cwd = path.join(tmp, 'project');
  save(cwd, 'file', 'work');
  const code = `
    const fs = require('node:fs');
    const r = JSON.parse(fs.readFileSync(0, 'utf8'));
    let denied = false;
    try { fs.writeFileSync(r.cwd + '/file', 'overwrite'); } catch { denied = true; }
    const info = [denied, fs.readFileSync(r.cwd + '/file', 'utf8'), fs.existsSync('./extra.js'), r, typeof loopConnect];
    fs.writeSync(1, JSON.stringify({ok:false, failures:[{file:'file',why:'未通过'}], summary:JSON.stringify(info)}));`;
  const { m, dir, enable } = install({ type: 'verifier', permissions: { ...permissions, fs: 'workdir-read' } }, code);
  save(dir, 'extra.js', 'unlisted');
  enable();
  const w = workflow(registry), job = { id: 'task', verify: 'node --test', private: 'forbidden', verifyBase: { code: 0, fails: [] } };
  const files = [{ st: 'M', path: 'file' }];
  const failed = await w.check(w.applicable(job), job, files, cwd);
  assert.equal(failed.verifier, m.id);
  assert.deepEqual(JSON.parse(failed.out), [true, 'work', false,
    { cwd: '/work', files, base: job.verifyBase, job: { id: job.id, lock: [], verify: job.verify } }, 'undefined']);
  assert.equal(fs.readFileSync(path.join(cwd, 'file'), 'utf8'), 'work');
  await assert.rejects(w.check([m.id], job, files, ''), /需要本机工作副本/);
});

test('Linux 沙箱的输出必须是单个 JSON，超额就结束且不回传插件日志', async t => {
  if (!boxAvailable) return t.diagnostic('非 Linux 或没有可用的 bwrap');
  const { registry, install } = fixture(t);
  for (const [code, reason] of [
    ["require('fs').writeSync(1, '{} {}')", /单个 JSON/],
    ["for (;;) require('fs').writeSync(1, 'x'.repeat(4096))", /输出太大/],
    ["throw Error('private')", /运行失败/],
  ]) {
    const { m, enable } = install({}, code);
    enable();
    await assert.rejects(registry.run(m.id, {}, { timeoutMs: 8000 }), e => {
      assert.match(e.message, reason);
      assert.doesNotMatch(e.message, /private/);
      return true;
    });
  }
});

test('独立部署只靠随包发行公钥和版本，拒绝其他发行者签的清单', t => {
  const { remote, dataDir, install } = fixture(t);
  // 独立 VPS 只有 remote/，用暂存目录作为模块位置，依赖和实际发布的相同。
  const file = require.resolve('../plugins.js'), mod = { exports: {} };
  vm.compileFunction(fs.readFileSync(file, 'utf8'), ['module', 'require', '__dirname'])(
    mod, require('node:module').createRequire(file), remote);
  const shipped = mod.exports.createRegistry({ dataDir, platform: 'linux' });
  assert.deepEqual(shipped.verifiers(), [LOCK]);
  const { m, dir } = install();
  const foreign = crypto.generateKeyPairSync('ed25519').privateKey;
  save(dir, 'plugin.json', { ...m, sig: crypto.sign(null, Buffer.from(manifest.signedText(m)), foreign).toString('base64') });
  const row = shipped.list().find(p => p.id === m.id);
  assert.equal(row.signed, false);
  assert.match(row.reason, /验签/);

  // 回环安装目录和更新、工具包共用 local/release-root.js。VPS 的文件不能替换这份信任根。
  const app = path.dirname(remote);
  save(app, 'VERSION', '1.2.33\n');
  save(app, 'local/release-root.js', `'use strict';\nmodule.exports = ${JSON.stringify(pubkey)};\n`);
  save(remote, 'plugin-release.json', { version: '2.0.0',
    pubkey: crypto.createPublicKey(foreign).export({ type: 'spki', format: 'pem' }) });
  const local = () => mod.exports.createRegistry({ dataDir, platform: 'linux', localControl: true }).list();
  assert.equal(local().find(p => p.id === LOCK).enabled, true);
  assert.match(local().find(p => p.id === m.id).reason, /验签/);
  save(app, 'local/release-root.js', 'module.exports = false;');
  assert.equal(local().some(p => p.signed), false);
});

test('已停用的内置插件只验文件不执行入口，重新启用失败不改变开关', t => {
  const { builtinDir, registry, init } = fixture(t);
  const dir = path.join(builtinDir, LOCK);
  const good = manifest.readManifest(dir), code = "throw Error('不能运行')";
  registry.setEnabled(LOCK, good.version, false);
  save(dir, 'index.js', code);
  save(dir, 'plugin.json', sign({ ...good, files: descriptor(code).files }));
  assert.equal(registry.list()[0].reason, '');
  assert.throws(() => registry.setEnabled(LOCK, good.version, true), /不可用/);
  assert.deepEqual(init().verifiers(), []);
  save(dir, 'index.js', code.replace('不能', '可以'));
  assert.match(registry.list()[0].reason, /哈希/);
});

test('启用后未刷新列表就篡改程序也拒绝调用', async t => {
  const { registry, install } = fixture(t);
  const { m, dir, enable } = install();
  enable();
  save(dir, 'index.js', source.replace('{}', '[]'));
  await assert.rejects(registry.run(m.id, {}), /哈希/);
  assert.match(registry.list().find(p => p.id === m.id).reason, /哈希/);
});

test('再次使用时复核所有文件，整层目录换成指向原包的链接也拒绝', async t => {
  const { registry, install, tmp } = fixture(t);
  const { dir, m, enable } = install();
  const name = 'lib/data.txt', bytes = 'first';
  save(dir, name, bytes);
  save(dir, 'plugin.json', sign({ ...m, files: [...m.files, { path: name, size: bytes.length, sha256: manifest.sha256(bytes) }] }));
  enable();
  save(dir, name, 'other');
  await assert.rejects(registry.run(m.id, {}), /哈希.*lib\/data\.txt/);
  save(dir, name, bytes);
  assert.ok(registry.list().find(row => row.id === m.id).enabled);
  const parent = path.dirname(dir), moved = path.join(tmp, 'moved');
  fs.renameSync(parent, moved);
  fs.symlinkSync(moved, parent, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(registry.run(m.id, {}), /目录/);
  assert.match(registry.list().find(row => row.id === m.id).reason, /目录/);
});

test('内置测试锁验过之后被篡改或移走，派单和风险检查都不能再取用上次的入口', t => {
  const { registry, builtinDir, tmp } = fixture(t);
  const dir = path.join(builtinDir, LOCK), w = workflow(registry);
  const job = { lock: ['test'] }, m = manifest.readManifest(dir);
  const code = fs.readFileSync(path.join(dir, 'index.js'), 'utf8');
  assert.deepEqual(w.effective(job), job.lock);
  save(dir, 'index.js', code + ' ');
  assert.equal(w.effective(job), undefined);
  assert.deepEqual(w.lockedFiles(job, [{ path: 'test/file' }]), []);
  assert.match(registry.list()[0].reason, /哈希/);
  save(dir, 'index.js', code);
  assert.equal(registry.list()[0].enabled, true);
  save(dir, 'plugin.json', { ...m, sig: undefined });
  assert.deepEqual(w.paths(['test']), []);
  assert.deepEqual(registry.verifiers(), []);
  assert.match(registry.list()[0].reason, /未签名/);
  fs.renameSync(dir, path.join(tmp, 'removed'));
  const row = registry.list().find(p => p.id === LOCK);
  assert.equal(row.enabled, false);
  assert.match(row.reason, /缺失/);
});

test('Linux 沙箱普通 Node 入口也能用标准流读一个请求、写一个响应', async t => {
  if (!boxAvailable) return t.diagnostic('非 Linux 或没有可用的 bwrap');
  const { registry, install } = fixture(t);
  const code = `if (require.main === module) {
    let input = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', chunk => { input += chunk; });
    process.stdin.on('end', () => console.log(JSON.stringify(JSON.parse(input))));
  }`;
  const { m, enable } = install({}, code);
  enable();
  const text = '一份请求'.repeat(10000);
  assert.deepEqual(await registry.run(m.id, { text, secrets: { hidden: 'no' } }, { timeoutMs: 9000 }), { text, cwd: '' });
});

test('有网络权限也能从标准输入同步读到一份 JSON，读完即 EOF，不把代理管道当作请求', async t => {
  if (!boxAvailable) return t.diagnostic('非 Linux 或没有可用的 bwrap');
  const { registry, install } = fixture(t);
  const code = `
    const fs = require('node:fs');
    const req = JSON.parse(fs.readFileSync(0, 'utf8'));
    const eof = fs.readFileSync(0).length === 0;
    loopConnect('not-allowed.example:993').then(() => process.exit(1), () => {
      fs.writeSync(1, JSON.stringify({ req, eof, entry: fs.readFileSync(__filename).length > 0 }));
    });`;
  const { m, enable } = install({ permissions: { ...permissions, net: ['allowed.example:993'], secrets: ['named'] } }, code);
  enable();
  const text = '中文'.repeat(20000);
  const result = await registry.run(m.id, { text }, { secrets: { named: 'one', other: 'two' }, timeoutMs: 5000 });
  assert.deepEqual(result, { req: { text, cwd: '', secrets: { named: 'one' } }, eof: true, entry: true });
});

test('真实节点轮询只收锁路径，排队时关锁不要求旧节点支持锁，其他验证器在控制面查回执', async t => {
  const { flow, builtinDir, dataDir, registry } = fixture(t);
  const code = `module.exports = () => ({ verify({ files, job }) {
    return { ok: false, failures: [{file: files[0]?.path || '无改动', why: job.id}], summary: '' };
  } })`;
  const m = sign(descriptor(code, { runtime: 'builtin', type: 'verifier', id: 'test.result' }));
  save(path.join(builtinDir, m.id), 'index.js', code);
  save(path.join(builtinDir, m.id), 'plugin.json', m);
  const signWindow = testWindow(dataDir), f = flow('personal');
  await f.nodes.register(signWindow({ id: 'worker', name: 'worker', action: 'add' }));
  const node = (route, values) => f.nodes.handle('worker', '/node/' + route, { v: 1, ...values });
  const hello = lockCheck => node('hello', { node: 'worker', platform: 'linux', version: 'fixture', concurrency: 1,
    requiresApproval: false, lockCheck, projects: [{ id: 'demo', label: '项目', path: '/node-only' }], executors: [{ id: 'cursor' }] });
  await hello(true);
  const checks = [];
  t.mock.method(f.nodes, 'missingLock', async (name, project, lock) => { checks.push([name, project, lock]); return ''; });
  for (const scenario of ['locked', 'empty', 'on', 'off']) {
    const on = scenario !== 'off', lock = scenario === 'locked' ? ['.'] : ['tests'];
    const [status, job] = await f.handle('/flow/jobs', 'POST', new URLSearchParams(), () => ({
      node: 'worker', project: 'demo', executor: 'cursor', prompt: '测试', model: 'demo', account: 'fixture', mode: 'write',
      pre_review: false, lock,
    }), 'console');
    assert.equal(status, 200, job.error);
    if (!on) {
      registry.setEnabled(LOCK, '1.0.0', false);
      await hello(false);
    }
    const [spec] = (await node('poll', { running: [] })).jobs;
    assert.equal(spec.id, job.id);
    assert.deepEqual(spec.lock, on ? lock : undefined);
    assert.doesNotMatch(JSON.stringify(spec), /test\.result|loop\.test-lock|plugin\.json/);
    const reply = require('./helpers/fake-node.js').fixtureResult(spec);
    if (scenario === 'locked') reply.verifies.push(core.lockResult(lock, reply.files));
    if (scenario === 'empty') {
      delete reply.patch; delete reply.sha256; delete reply.patchSize;
      reply.files = [];
    }
    await node('result', reply);
    const j = f._t.jobs().find(row => row.id === job.id);
    if (scenario === 'empty') {
      assert.equal(j.status, 'failed', j.log);
      assert.equal(j.verifyResult.verifier, m.id);
      continue;
    }
    assert.equal(j.status, 'awaiting', j.log);
    if (scenario === 'locked') {
      assert.deepEqual(j.verifyResult, reply.verifies[0]);
      continue;
    }
    assert.equal(j.verifyResult.verifier, m.id);
    assert.equal(j.verifyResult.out, reply.files[0].path + '：' + job.id);
    assert.ok(j.risk.includes('验证器未通过：' + m.id));
  }
  assert.deepEqual(checks, [['worker', 'demo', ['.']], ...Array(3).fill(['worker', 'demo', ['tests']])]);
});

test('联网插件的 Worker 继承只读范围，不能再建 Worker 或读取其他文件', async t => {
  if (Number(process.versions.node.split('.')[0]) < 22) return t.diagnostic('此 Node 没有发行版使用的权限参数');
  const { tmp } = fixture(t), stage = path.join(tmp, 'stage');
  const channel = path.join(stage, 'channel.cjs'), entry = path.join(stage, 'index.js');
  save(stage, 'index.js', `
    process.stdin.once('data', chunk => {
      const path = JSON.parse(chunk).outside;
      const has = process.permission.has.bind(process.permission);
      process.stdout.write(JSON.stringify([typeof loopConnect, has('fs.read', __filename),
        has('fs.write', __filename), has('fs.read', path), has('worker'), has('child')]));
    });`);
  fs.copyFileSync(require.resolve('../plugin-channel.js'), channel);
  const child = cp.spawn(process.execPath, ['--no-warnings', '--experimental-permission',
    '--allow-fs-read=' + stage, '--allow-worker', channel, entry], { windowsHide: true, timeout: 15000 });
  const output = [], errors = [];
  child.stdout.on('data', d => output.push(d));
  child.stderr.on('data', d => errors.push(d));
  child.stdin.end(JSON.stringify({ outside: path.join(tmp, 'file') }) + '\n');
  const [code] = await once(child, 'close');
  assert.equal(code, 0, Buffer.concat(errors).toString());
  assert.deepEqual(JSON.parse(Buffer.concat(output)), ['function', true, false, false, false, false]);
});

if (process.platform === 'win32' && process.env.VPSC_TEST_RUNNER_STATE) {
  test('Windows 真机低权限账户运行沙箱，核对网络、密钥、项目只读和超时', async t => {
    const { install, tmp } = fixture(t);
    const dataDir = process.env.VPSC_TEST_RUNNER_STATE;
    const run = (fields, src, input, opts) => {
      const { m, dir } = install(fields, src);
      const files = manifest.verifiedFiles(dir, manifest.verifyPluginManifest(m, pubkey));
      return sandbox.runSandbox(m, files, input, { dataDir, ...opts });
    };
    const code = `
      process.stdin.once('data', async input => {
        const r = JSON.parse(input);
        const rejected = [];
        for (const name of ['other.invalid:993', 'example.com:80']) {
          try { await loopConnect(name); } catch { rejected.push(name); }
        }
        process.stdout.write(JSON.stringify({ denied: rejected, allowed: r.secrets, user: process.env.USERNAME,
          canRead: process.permission.has('fs.read', r.outside), cwd: r.cwd, entry: require('fs').existsSync('./index.js') }));
      });`;
    const cwd = path.join(tmp, 'project');
    save(cwd, 'file', 'before');
    const result = await run({ permissions: { ...permissions, net: ['example.com:993'], secrets: ['named'] } },
      code, { outside: path.join(cwd, 'file'), cwd }, { secrets: { named: 'one', hidden: 'two' } });
    assert.deepEqual(result, { denied: ['other.invalid:993', 'example.com:80'], allowed: { named: 'one' },
      user: 'vpsc-runner', canRead: false, cwd: '', entry: true });
    const check = await run({ type: 'verifier', permissions: { ...permissions, fs: 'workdir-read' } }, `
      const fs = require('node:fs');
      const f = JSON.parse(fs.readFileSync(0, 'utf8')).cwd + '/file';
      let ok = false;
      try { fs.writeFileSync(f, 'overwrite'); } catch { ok = true; }
      console.log(JSON.stringify({ ok, failures: [], summary: fs.readFileSync(f, 'utf8') }));`,
    { cwd, job: { id: 'a' }, files: [] });
    assert.deepEqual(check, { ok: true, failures: [], summary: 'before' });
    assert.equal(fs.readFileSync(path.join(cwd, 'file'), 'utf8'), 'before');
    await assert.rejects(run({}, 'setInterval(() => {}, 1000)', {}, { timeoutMs: 1500 }), /运行超时/);
  });
}

test('发行版和回环暂存包按同一发行根签内置清单，只带列入清单的文件', t => {
  const { tmp } = fixture(t), root = path.join(tmp, 'source');
  fs.mkdirSync(path.join(root, 'local'), { recursive: true });
  save(root, 'remote/plugins/unlisted.js', '不应打包');
  const build = require.resolve('../../tools/build-product.js'), load = require('node:module').createRequire(build);
  const run = vm.compileFunction(fs.readFileSync(build, 'utf8').replace(/^#![^\n]*/, ''), ['require', '__dirname', 'process', 'console']);
  const keyPath = path.join(tmp, 'in-memory'), pubPath = path.join(root, 'product', 'update-pubkey.pem');
  const io = { ...fs, existsSync: file => file === keyPath || fs.existsSync(file),
    readFileSync: (file, opts) => file === keyPath ? signKey.export({ type: 'pkcs8', format: 'pem' }) :
      file === pubPath ? pubkey : fs.readFileSync(file, opts) };
  for (const edition of ['product', 'loop']) {
    const end = Error('暂存完成');
    const proc = { argv: ['node', build, '--stage-only', '--edition', edition], env: {
      VPSC_SIGN_KEY: keyPath, VPSC_VERSION: '1.2.34', VPSC_UPDATE_FEED: '',
    }, exit(code) { assert.equal(code, 0); throw end; } };
    const imports = name => name === 'fs' ? io : name === path.join(root, 'local', 'update.js') ? require('../../local/update.js') : load(name);
    assert.throws(() => run(imports, path.join(root, 'tools'), proc, { log() {}, error: assert.fail }), e => e === end);
    const app = path.join(root, 'dist', edition + '-stage', 'app');
    const key = require(path.join(app, 'local', 'release-root.js'));
    assert.equal(key, pubkey);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(app, 'remote', 'plugin-release.json'))), { pubkey: key, version: '1.2.34' });
    const plugins = path.join(app, 'remote', 'plugins'), dir = path.join(plugins, LOCK);
    assert.deepEqual(fs.readdirSync(plugins), [LOCK]);
    const m = manifest.verifyPluginManifest(manifest.readManifest(dir), key);
    assert.equal(m.runtime, 'builtin');
    assert.equal(manifest.verifiedFiles(dir, m).has(m.entry), true);
  }
  assert.equal(fs.existsSync(keyPath), false);
});

if (process.platform === 'linux') test('搭建向导生成的脚本传完多级插件目录后，入口和二进制资源仍可验签', async t => {
  const { tmp, remote, init } = fixture(t);
  for (const f of ['agent.js', 'install.sh', 'setup/console.sh']) save(remote, f, '');
  const dir = path.join(remote, 'plugins', LOCK), m = manifest.readManifest(dir);
  const resource = 'assets/sample.dat', bytes = Buffer.from([0, 255, 13, 10, 0, 32]);
  fs.mkdirSync(path.join(dir, 'assets'));
  fs.writeFileSync(path.join(dir, resource), bytes);
  save(dir, 'plugin.json', sign({ ...m, files: [...m.files, {
    path: resource, size: bytes.length, sha256: manifest.sha256(bytes),
  }] }));
  const before = process.env.VPSC_SETUP_SELFTEST;
  let script;
  try {
    process.env.VPSC_SETUP_SELFTEST = '1';
    const setup = require('../../local/setup.js')({ ED: { ROOT: path.dirname(remote) }, SSH_BIN: 'ssh' });
    script = setup._t.uploadScript();
  } finally {
    if (before === undefined) delete process.env.VPSC_SETUP_SELFTEST;
    else process.env.VPSC_SETUP_SELFTEST = before;
  }
  // 只在临时 HOME 展开上传内容，不跑安装脚本、不连 SSH。
  const home = path.join(tmp, '测试 用户');
  fs.mkdirSync(home);
  await new Promise((resolve, reject) => {
    const proc = cp.execFile('/bin/bash', ['-s'], { cwd: home, env: { HOME: home, PATH: '/usr/bin:/bin' } },
      err => err ? reject(err) : resolve());
    proc.stdin.end(script);
  });
  const builtinDir = path.join(home, 'vps-console', 'plugins');
  assert.deepEqual(init({ builtinDir }).verifiers(), [LOCK]);
  assert.deepEqual(fs.readFileSync(path.join(builtinDir, LOCK, resource)), bytes);
});
