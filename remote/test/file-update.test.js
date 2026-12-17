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
    const [moduleName, dir, role] = process.argv.slice(1);
    const settings = require(moduleName), fs = require('fs'), path = require('path');
    settings.read(dir);
    const marker = n => path.join(dir, 'step-' + n);
    const signal = n => fs.writeFileSync(marker(n), '');
    async function wait(n) {
      const end = Date.now() + 30000;
      while (!fs.existsSync(marker(n))) {
        if (Date.now() >= end) throw Error('等待另一个进程超时');
        await new Promise(r => setTimeout(r, 20));
      }
    }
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
      const p = spawn(process.execPath, ['-e', script, require.resolve('../../local/node-config.js'), dir, role], { stdio: 'inherit' });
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

test('局部保存保留磁盘上的其他键，停用时允许原项目目录已搬走', async t => {
  const dir = tempHome(t), cfg = settings.defaults();
  const project = { id: 'moved', label: '搬走的仓库', path: path.join(dir, 'missing'), executors: [], verify: [], copyIgnored: [] };
  require('../platform/index.js').privateWrite(path.join(dir, 'node.json'), JSON.stringify({ ...cfg, enabled: true, projects: [project], otherVersion: 1 }));
  await require('../../local/node-console.js').controller(dir).action({ action: 'disable' });
  assert.deepEqual(settings.read(dir), { ...cfg, enabled: false, projects: [project], otherVersion: 1 });
});
