'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');
const settings = require('../../local/node-config.js');
const { advanceCursor } = require('../flow-hook.js');
const fileUpdate = require('../file-update.js');

function tempHome(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfg-race-'));
  for (const k of ['HOME','USERPROFILE']) {
    const before = process.env[k]; process.env[k] = dir;
    t.after(() => { if (before === undefined) delete process.env[k]; else process.env[k] = before; });
  }
  assert.equal(os.homedir(), dir);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));
  return dir;
}
test('两个常驻子进程轮流改不同键，都以锁内读到的配置为准', async t => {
  const dir = tempHome(t);
  settings.save(dir, settings.defaults());
  const script = `
    const [moduleName, waitForMod, dir, role] = process.argv.slice(1);
    const settings = require(moduleName), { waitFor } = require(waitForMod), fs = require('fs'), path = require('path');
    settings.read(dir);
    const marker = n => path.join(dir, 'step-' + n);
    const signal = n => fs.writeFileSync(marker(n), '');
    const wait = n => waitFor(() => fs.existsSync(marker(n)), { timeout: 30000, step: 20, message: '等待另一个进程超时' });
    async function run() {
      signal('ready-' + role);
      await wait('ready-' + (role === 'a' ? 'b' : 'a'));
      for (let i = role === 'a' ? 1 : 2; i <= 4; i += 2) {
        if (i > 1) await wait(i - 1);
        settings.update(dir, role === 'a' ? { concurrency: i + 1 } : { tags: [i === 2 ? 'first' : 'second'] });
        signal(i);
      }
    }
    run().catch(e => { console.error(e.message); process.exitCode = 1; });
  `;
  function worker(role) {
    return new Promise((resolve, reject) => {
      const p = spawn(process.execPath, ['-e', script, require.resolve('../../local/node-config.js'), require.resolve('./helpers/wait-for.js'), dir, role], { stdio: 'inherit' });
      p.once('error', reject);
      p.once('close', code => code === 0 ? resolve() : reject(Error('子进程退出码 ' + code)));
    });
  }
  await Promise.all([worker('a'), worker('b')]);
  assert.equal(settings.read(dir).concurrency, 4); assert.deepEqual(settings.read(dir).tags, ['second']);
});

test('新锁等待超时不写，10 秒过期接管，校验失败释放锁', t => {
  const dir = tempHome(t), lock = path.join(dir, 'node.json.lock');
  settings.save(dir, settings.defaults());
  fs.writeFileSync(lock, '');
  assert.throws(() => settings.update(dir, { concurrency: 4 }), /请稍后再试/);
  assert.equal(settings.read(dir).concurrency, 0); // 新装默认自动
  const old = new Date(Date.now() - 11000); fs.utimesSync(lock, old, old);
  settings.update(dir, { concurrency: 3 });
  assert.throws(() => settings.update(dir, { concurrency: 11 }), /并发/);
  assert.equal(fs.existsSync(lock), false); assert.equal(settings.read(dir).concurrency, 3);
});

test('hook 游标在写锁内取最大时间、事件序号和同文件偏移，旧轮转结果不能覆盖', t => {
  const file = path.join(tempHome(t), 'cursor');
  const read = () => JSON.parse(fs.readFileSync(file));
  fs.writeFileSync(file, '10');
  advanceCursor(file, 0, 5, undefined); assert.equal(read(), 10);
  const board = { seq: 9, ino: 1, offset: 80 };
  advanceCursor(file, 10, 30, board);
  for (const stale of [undefined, { ...board, seq: 8, offset: 90 }, { ...board, offset: 45 }])
    advanceCursor(file, 10, 20, stale);
  assert.deepEqual(read(), { at: 30, board });
  const saved = read(), rotated = { ...board, ino: 2, offset: 10 };
  advanceCursor(file, saved, 31, rotated);
  advanceCursor(file, saved, 32, board);
  assert.deepEqual(read(), { at: 32, board: rotated });
});

// 直接调用 server.js 的两个设置处理器。只载入定义，不启动 SSH、HTTP 或节点进程。
function handlers() {
  const file = require.resolve('../../local/server.js'), source = fs.readFileSync(file, 'utf8');
  const code = source.slice(source.indexOf('const AGY_MCP ='), source.indexOf('function sshArgs('));
  return require('node:vm').runInNewContext(code + '\n;({ localFlowLink, agyFlow })', {
    require(id) { assert.equal(id, '../remote/file-update.js'); return fileUpdate; },
    fs, path, os, process, localControl: true, ROOT: os.homedir(), cfg: { local: { agent: 3920 } }, ED: { loop: true, CONTROL_DIR: os.homedir() }
  });
}
for (const app of ['Claude','反重力']) test(app + ' MCP 配置被改一次重算，再改报错，保留其他键', async t => {
  const home = tempHome(t), api = handlers(), claude = app === 'Claude';
  const file = claude ? path.join(home, '.claude.json') : path.join(home, '.gemini/config/mcp_config.json');
  const set = claude ? api.localFlowLink : api.agyFlow;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const initial = { top: 1, mcpServers: { other: { command: 'other' } } };
  fs.writeFileSync(file, JSON.stringify(initial));
  const original = fs.readFileSync, read = () => JSON.parse(original(file));
  let conflicts = 1, writes = 0;
  t.mock.method(fs, 'readFileSync', function (name, ...args) {
    const result = original.call(fs, name, ...args);
    if (name === file && conflicts > 0) {
      conflicts--;
      const doc = JSON.parse(result); doc.top = 'external' + 'x'.repeat(++writes);
      doc.mcpServers.other.extra = writes;
      fs.writeFileSync(file, JSON.stringify(doc));
    }
    return result;
  });
  await set({ on: true });
  assert.ok(read().mcpServers.flow); assert.equal(read().top, 'externalx'); assert.equal(read().mcpServers.other.extra, 1);
  conflicts = 2;
  await assert.rejects(async () => set({ on: false }), /配置正在被别的程序改，请稍后再试/);
  assert.equal(writes, 3); assert.ok(read().mcpServers.flow);
  assert.equal(read().top, 'externalxxx'); assert.equal(read().mcpServers.other.extra, 3);
  await set({ on: false });
  assert.deepEqual(read(), { top: 'externalxxx', mcpServers: { other: { command: 'other', extra: 3 } } });
});

for (const app of ['Claude', '反重力']) test(app + ' MCP 拒绝把截断或非对象配置当成空白新文件', async t => {
  const home = tempHome(t), api = handlers(), claude = app === 'Claude';
  const file = claude ? path.join(home, '.claude.json') : path.join(home, '.gemini/config/mcp_config.json');
  const set = claude ? api.localFlowLink : api.agyFlow;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  await set({ on: true });
  assert.ok(JSON.parse(fs.readFileSync(file)).mcpServers.flow);
  for (const text of ['{', 'null', '[]', '{"mcpServers":false}', '{"mcpServers":[]}']) {
    fs.writeFileSync(file, text);
    await assert.rejects(async () => set({ on: true }), /MCP/);
    assert.equal(fs.readFileSync(file, 'utf8'), text);
    assert.equal(fs.existsSync(file + '.vpsc.lock'), false);
  }
  // 反重力首次运行留下的 0 字节或只有空白的配置里没有可丢的内容，照常写入。
  for (const text of ['', ' \n']) {
    fs.writeFileSync(file, text);
    await set({ on: true });
    assert.ok(JSON.parse(fs.readFileSync(file)).mcpServers.flow);
    assert.equal(fs.existsSync(file + '.vpsc.lock'), false);
  }
});

test('同一文件、时间戳和长度均未变化，仍能识别不同内容并从最新版本重算', t => {
  const file = path.join(tempHome(t), '.claude.json');
  fs.writeFileSync(file, '{"other":1}');
  // 模拟同一个文件系统时钟刻度内的两次原地写入，不依赖真机时间精度。
  for (const method of ['lstatSync', 'fstatSync']) {
    const stat = fs[method];
    t.mock.method(fs, method, (...args) => {
      const s = stat(...args);
      if (s?.isFile() && typeof s.mtimeNs === 'bigint') s.mtimeNs = s.ctimeNs = 1n;
      return s;
    });
  }
  let attempts = 0;
  fileUpdate.mcpConfig(file).edit(doc => {
    if (!attempts++) fs.writeFileSync(file, '{"other":2}');
    doc.mcpServers = { flow: { command: 'demo' } };
  });
  assert.equal(attempts, 2);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), { other: 2, mcpServers: { flow: { command: 'demo' } } });
});

test('局部保存保留磁盘上的其他键，停用时允许原项目目录已搬走', async t => {
  const dir = tempHome(t), cfg = settings.defaults();
  const project = { id: 'moved', label: '搬走的仓库', path: path.join(dir, 'missing'), executors: [], verify: [], copyIgnored: [] };
  require('../platform/index.js').privateWrite(path.join(dir, 'node.json'), JSON.stringify({ ...cfg, enabled: true, projects: [project], otherVersion: 1 }));
  await require('../../local/node-console.js').controller(dir).action({ action: 'disable' });
  assert.deepEqual(settings.read(dir), { ...cfg, enabled: false, projects: [project], otherVersion: 1 });
});

function serverConfig(t) {
  const home = fs.realpathSync(tempHome(t)), app = path.join(home, 'vps-console');
  const claude = path.join(home, '.claude.json'), agy = path.join(home, '.gemini', 'config', 'mcp_config.json');
  for (const f of [path.join(app, 'flow-mcp.js'), path.join(app, 'codex-mcp.js'), path.join(home, '.local', 'bin', 'codex')]) {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, '');
  }
  const handle = require('../ops.js')({
    HOME: home, NAME_RE: /^[\w-]+$/, slotPaths: () => ({ json: [claude] }), listSlotNames: async () => [],
  });
  async function post(route, body) {
    let reply;
    await handle(route, 'POST', null, () => body, (_, code, obj) => { assert.equal(code, 200); reply = obj; });
    return reply;
  }
  return { claude, agy, post };
}

test('服务端同时登记两个 agy 桥，各自只改一个键，不碰旧临时文件和手工同名项', async t => {
  const { agy, post } = serverConfig(t);
  fs.mkdirSync(path.dirname(agy), { recursive: true });
  fs.writeFileSync(agy + '.vpsc-tmp', '另一个进程的内容');
  const read = () => JSON.parse(fs.readFileSync(agy));
  fs.writeFileSync(agy, JSON.stringify({ version: 42, mcpServers: { custom: { command: 'user' } } }));
  const link = () => post('/collab', { target: 'agy', action: 'link' });
  const results = await Promise.allSettled([link(), post('/flow/link', { target: 'agy', on: true })]);
  for (const r of results) assert.equal(r.status, 'fulfilled', r.reason?.message);
  assert.deepEqual(Object.keys(read().mcpServers).sort(), ['codex', 'custom', 'flow']);
  assert.equal(read().version, 42);
  assert.equal(fs.readFileSync(agy + '.vpsc-tmp', 'utf8'), '另一个进程的内容');
  const manual = read();
  manual.mcpServers.codex = { command: 'manual' };
  fs.writeFileSync(agy, JSON.stringify(manual));
  await assert.rejects(link(), /已有.*codex/);
  assert.deepEqual(read(), manual);
  for (const invalid of ['{', '[]', '{"mcpServers":[]}']) {
    fs.writeFileSync(agy, invalid);
    await assert.rejects(post('/flow/link', { target: 'agy', on: true }));
    assert.equal(fs.readFileSync(agy, 'utf8'), invalid);
  }
});

for (const app of ['Claude', 'agy']) test('服务端 ' + app + ' 在读写之间遇到外部编辑，重算一次，持续冲突不强写', async t => {
  const { agy, claude, post } = serverConfig(t);
  const isAgy = app === 'agy', file = isAgy ? agy : claude;
  const add = () => isAgy ? post('/flow/link', { target: 'agy', on: true })
    : post('/mcp', { action: 'add', name: 'flow', transport: 'stdio', command: ['example'] });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ mcpServers: {} }));
  const read = fs.readFileSync, doc = () => JSON.parse(read(file));
  let conflicts = 1, writes = 0;
  t.mock.method(fs, 'readFileSync', (f, ...args) => {
    const data = read(f, ...args);
    if (f === file && conflicts > 0) {
      assert.ok(fs.existsSync(file + '.vpsc.lock'));
      const j = JSON.parse(data);
      j.mcpServers.external = { command: 'keep' + ++writes };
      j.other = 'x'.repeat(writes);
      conflicts--;
      fs.writeFileSync(f, JSON.stringify(j));
    }
    return data;
  });
  assert.equal((await add()).ok, true);
  assert.equal(doc().mcpServers.external.command, 'keep1');
  assert.ok(doc().mcpServers.flow);
  conflicts = 2;
  await assert.rejects(add(), /配置正在被别的程序改/);
  assert.equal(doc().other, 'xxx');
  assert.equal(doc().mcpServers.external.command, 'keep3');
  assert.equal(fs.existsSync(file + '.vpsc.lock'), false);
});

test('Claude 写后核验不占锁，只补回旧版本，遇到同名新设置停止', async t => {
  const { claude, post } = serverConfig(t);
  const add = command => post('/mcp', { action: 'add', name: 'flow', transport: 'stdio', command: [command] });
  const read = () => JSON.parse(fs.readFileSync(claude));
  const timer = global.setTimeout;
  let rounds = 0;
  t.mock.method(global, 'setTimeout', (fn, ms, ...args) => {
    if (ms !== 2000) return timer(fn, ms, ...args);
    assert.equal(fs.existsSync(claude + '.vpsc.lock'), false, '等 Claude 期间其他写方不必等锁');
    const doc = read();
    doc.unrelated = ++rounds;
    // 第一轮写回旧缓存，第二轮只改无关键，第三轮另一写方明确改了同名项。
    if (rounds === 1) delete doc.mcpServers.flow;
    if (rounds === 3) doc.mcpServers.flow = { command: 'manual' };
    fs.writeFileSync(claude, JSON.stringify(doc));
    queueMicrotask(fn);
  });
  await add('first');
  assert.equal(rounds, 2);
  assert.equal(read().mcpServers.flow.command, 'first');
  assert.equal(read().unrelated, 2);
  await assert.rejects(add('second'), /同名 MCP 配置/);
  assert.equal(rounds, 3);
  assert.equal(read().mcpServers.flow.command, 'manual');
  assert.equal(read().unrelated, 3);
});

test('新建反重力账号时共享配置已被另一进程建立，不能用空配置覆盖', async t => {
  const home = tempHome(t);
  const ai = require('../ai.js')({ HOME: home, CONF_DIR: home, NAME_RE: /^[\w-]+$/ });
  const file = path.join(home, '.gemini', 'config', 'mcp_config.json');
  const mkdir = fs.promises.mkdir;
  const prior = JSON.stringify({ mcpServers: { custom: { command: 'keep' } } });
  let inserted = false;
  t.mock.method(fs.promises, 'mkdir', async (dir, opts) => {
    const result = await mkdir(dir, opts);
    if (dir === path.dirname(file) && !inserted) {
      inserted = true;
      fs.writeFileSync(file, prior);
    }
    return result;
  });
  t.mock.method(fs.promises, 'symlink', async () => {});
  const [code] = await ai.handle('/ai/accounts', 'POST', null, () => ({ tool: 'agy', name: 'demo' }));
  assert.equal(code, 200);
  assert.equal(inserted, true);
  assert.equal(fs.readFileSync(file, 'utf8'), prior);
});

test('插件页首次创建核验失败只撤销本次写入，已有配置被截断或关键段损坏时不覆盖', t => {
  const home = tempHome(t), tools = require('../tools.js');
  const file = tools.configFilePath(home, 'claude', 'default', true);
  const add = options => tools.writeClaude({
    home, accounts: ['default'], name: 'example', spec: { name: 'example', transport: 'stdio', command: 'demo' }, ...options,
  });
  assert.throws(() => add({ verifyHook() { throw Error('检查未通过'); } }), /检查未通过/);
  assert.equal(fs.existsSync(file), false);
  for (const raw of ['{', '{"mcpServers":[]}', '{"mcpServers":"旧数据"}', '{"projects":42}']) {
    fs.writeFileSync(file, raw);
    assert.throws(() => add(raw.includes('projects') ? { project: home } : {}), /读不懂/);
    assert.equal(fs.readFileSync(file, 'utf8'), raw);
    assert.equal(fs.existsSync(file + '.vpsc.lock'), false);
  }
  // 空文件没有可丢的配置（反重力首次运行就会留下 0 字节的 mcp_config.json），照常写入。
  fs.writeFileSync(file, '');
  add({});
  assert.ok(JSON.parse(fs.readFileSync(file, 'utf8')).mcpServers.example);
});

test('发布后立即被外部文件替换，不能把别人的版本当作自己的去回滚', t => {
  const home = tempHome(t), file = path.join(home, '.claude.json'), tools = require('../tools.js');
  const external = JSON.stringify({ mcpServers: { other: { command: 'manual' } } });
  fs.writeFileSync(file, '{"mcpServers":{}}');
  fs.writeFileSync(file + '.external', external);
  const rename = fs.renameSync;
  let replaced = false;
  t.mock.method(fs, 'renameSync', (src, dest) => {
    rename(src, dest);
    if (dest === file && !replaced) {
      replaced = true;
      rename(file + '.external', file);
    }
  });
  assert.throws(() => tools.writeClaude({ home, accounts: ['default'], name: 'example',
    spec: { name: 'example', transport: 'stdio', command: 'demo' } }), /别的程序改/);
  assert.ok(replaced);
  assert.equal(fs.readFileSync(file, 'utf8'), external);
  assert.equal(fs.existsSync(file + '.vpsc.lock'), false);
});

for (const tool of ['claude', 'agy']) test(tool + ' 插件页改 MCP 与桥接共用锁，保留并发改动，回滚也核对版本', t => {
  const home = tempHome(t), tools = require('../tools.js');
  const file = tools.configFilePath(home, tool, 'default', true);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{"mcpServers":{}}');
  const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  const put = doc => fs.writeFileSync(file, JSON.stringify(doc));
  const add = (name, verifyHook) => tools.writeTool(tool, {
    home, accounts: ['default'], name, spec: { name, transport: 'stdio', command: 'example' }, verifyHook,
  });
  let remaining = 1, changes = 0;
  const write = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', (dest, ...args) => {
    const result = write(dest, ...args);
    if (remaining && typeof dest === 'string' && dest.startsWith(file + '.') && dest.endsWith('.tmp') && !dest.includes('.vpsc-bak-')) {
      remaining--;
      put({ ...read(), extra: ++changes, mcpServers: { ...read().mcpServers, custom: { command: 'keep' } } });
    }
    return result;
  });
  assert.ok(add('one').ok);
  assert.equal(changes, 1);
  assert.equal(read().extra, 1);
  assert.equal(read().mcpServers.custom.command, 'keep');
  assert.equal(read().mcpServers.one.command, 'example');
  remaining = 2;
  assert.throws(() => add('two'), /配置正在被别的程序改/);
  assert.equal(read().extra, 3);
  assert.equal(read().mcpServers.two, undefined);
  assert.throws(() => add('three', () => {
    assert.ok(fs.existsSync(file + '.vpsc.lock'));
    put({ ...read(), extra: 4 });
    throw Error('写后检查失败');
  }), /别的程序改/);
  assert.equal(read().extra, 4);
  assert.equal(fs.existsSync(file + '.vpsc.lock'), false);
});
