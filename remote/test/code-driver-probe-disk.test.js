'use strict';
// 慢探测结果落盘：冷启动探完写盘；再启动先用盘上的、后台复探一次；程序文件变了就当没有；失败不落盘
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { createCodeDriver } = require('../code-driver');

// 轮询等条件成立，不硬等固定时间
async function until(ok, ms = 5000) {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw Error('等待超时');
    await new Promise((r) => setImmediate(r));
  }
}

function deferred() {
  let release;
  const promise = new Promise((r) => { release = r; });
  return { promise, release };
}

function fakeProc() {
  const p = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    pid: 0, exitCode: null, signalCode: null,
  });
  p.kill = () => { // 真进程被杀后 exit / close 是异步到的
    if (p.exitCode !== null) return;
    p.exitCode = 0;
    setImmediate(() => {
      p.stdout.end();
      p.emit('exit', 0);
      p.emit('close', 0);
    });
  };
  return p;
}

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-disk-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const claudeBin = path.join(dir, 'claude.exe');
  const agyBin = path.join(dir, 'agy.exe');
  fs.writeFileSync(claudeBin, 'claude');
  fs.writeFileSync(agyBin, 'agy');
  const file = path.join(dir, 'conf', 'flow', 'exec-probe-cache.json');
  const io = {
    dir, file, claudeBin, agyBin,
    claudeSpawns: 0, agySpawns: 0,
    gate: null, // 设成 deferred() 时，假 CLI 在放行前不回探测结果
    claudeTools: ['Read', 'Edit', 'Bash'], claudeFail: false,
    agyModes: ['default', 'accept-edits', 'auto'], agyFail: false,
  };
  const wait = () => (io.gate ? io.gate.promise : Promise.resolve());
  function spawn(exe) {
    const p = fakeProc();
    if (exe === claudeBin) {
      io.claudeSpawns++;
      wait().then(() => {
        if (p.exitCode !== null) return;
        if (io.claudeFail) return p.kill(); // 没给 init 就退出 = 探测失败
        p.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', tools: [...io.claudeTools, 'mcp__x__y'] }) + '\n');
      });
    } else if (exe === agyBin) {
      io.agySpawns++;
      const reply = (obj) => p.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\n');
      readline.createInterface({ input: p.stdin }).on('line', (line) => {
        const { id, method } = JSON.parse(line);
        wait().then(() => {
          if (method === 'initialize') reply({ id, result: { protocolVersion: 1, agentInfo: { version: '1.5.27' } } });
          else if (method === 'session/new') {
            if (io.agyFail) reply({ id, error: { code: -32000, message: 'boom' } });
            else reply({ id, result: { sessionId: 's1', modes: { currentModeId: 'default', availableModes: io.agyModes.map((m) => ({ id: m })) } } });
          }
        });
      });
      p.stdin.on('finish', () => { io.agyClosed = (io.agyClosed || 0) + 1; p.kill(); });
    } else {
      throw Error('未预期的启动：' + exe);
    }
    return p;
  }
  // --help 不给 --mode 取值列表，反重力才会走 ACP 会话探测
  const execFileSync = (exe) => (exe === claudeBin
    ? 'claude 2.1.0\n  --permission-mode <mode> (default, auto)\n  --permission-prompt-tool <tool>\n'
    : 'agy 1.5.27\n  --help  Show help\n');
  io.make = (extra = {}) => {
    const driver = createCodeDriver({
      HOME: dir,
      CONF_DIR: path.join(dir, 'conf'),
      bins: { claude: claudeBin, agy: agyBin, codex: '' },
      spawn, execFileSync, killTree: () => {},
      probeCacheFile: file,
      ...extra,
    });
    t.after(() => driver.close());
    return driver;
  };
  io.disk = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  return io;
}

const claudeKey = (io) => Object.keys(io.disk().entries).find((k) => k.startsWith('claude '));
const agyKey = (io) => Object.keys(io.disk().entries).find((k) => k.startsWith('agy '));

test('冷启动：两家探测都等结果，成功后写盘', async (t) => {
  const io = setup(t);
  const d = io.make();
  await d.ensureAllProbed();
  assert.equal(io.claudeSpawns, 1);
  assert.equal(io.agySpawns, 1);
  const tools = d.getCachedClaudeToolsProbe('claude', io.claudeBin);
  assert.deepEqual(tools.defaultTools, ['Read', 'Edit', 'Bash']);
  const disk = io.disk();
  assert.equal(disk.v, 1);
  const c = disk.entries[claudeKey(io)];
  assert.deepEqual(c.value.defaultTools, ['Read', 'Edit', 'Bash']);
  assert.equal(c.version, '2.1.0');
  const st = fs.statSync(io.claudeBin);
  assert.equal(c.stamp, `${st.size}:${st.mtimeMs}`);
  const a = disk.entries[agyKey(io)];
  assert.deepEqual(a.value.availableModes, ['default', 'accept-edits', 'auto']);
  assert.equal(a.version, '1.5.27');
});

test('再启动：直接用盘上结果，不等探测；后台只复探一次并刷新内存和盘', async (t) => {
  const io = setup(t);
  await io.make().ensureAllProbed();
  io.claudeSpawns = 0; io.agySpawns = 0;
  io.gate = deferred(); // 复探卡住不回
  io.claudeTools = ['Read', 'Write'];
  io.agyModes = ['default', 'plan'];
  const d = io.make();
  await d.ensureAllProbed(); // 卡住的探测不放行也能返回
  assert.deepEqual(d.getCachedClaudeToolsProbe('claude', io.claudeBin).defaultTools, ['Read', 'Edit', 'Bash']);
  const agy = await d.probeAcpAvailableModes('agy', io.agyBin);
  assert.equal(agy.supportsAuto, true);
  assert.deepEqual(agy.availableModes, ['default', 'accept-edits', 'auto']);
  const perm = d.permModesFor('agy');
  assert.equal(perm.auto.supported, true);
  await until(() => io.claudeSpawns === 1 && io.agySpawns === 1);
  await d.ensureAllProbed();
  await d.ensureAllProbed();
  assert.equal(io.claudeSpawns, 1, '每进程只后台复探一次');
  assert.equal(io.agySpawns, 1, '每进程只后台复探一次');
  io.gate.release();
  await until(() => {
    try {
      const disk = io.disk();
      return disk.entries[claudeKey(io)].value.defaultTools.join() === 'Read,Write'
        && disk.entries[agyKey(io)].value.availableModes.join() === 'default,plan';
    } catch { return false; }
  });
  assert.deepEqual(d.getCachedClaudeToolsProbe('claude', io.claudeBin).defaultTools, ['Read', 'Write']);
  const agy2 = await d.probeAcpAvailableModes('agy', io.agyBin);
  assert.equal(agy2.supportsAuto, false);
  assert.deepEqual(agy2.availableModes, ['default', 'plan']);
  assert.equal(io.claudeSpawns, 1);
  assert.equal(io.agySpawns, 1);
});

test('后台复探失败：本进程保留盘上结果，也不改写盘', async (t) => {
  const io = setup(t);
  await io.make().ensureAllProbed();
  const before = fs.readFileSync(io.file, 'utf8');
  io.claudeSpawns = 0; io.agySpawns = 0; io.agyClosed = 0;
  io.claudeFail = true; io.agyFail = true;
  const d = io.make();
  await d.ensureAllProbed();
  await until(() => io.claudeSpawns === 1 && io.agySpawns === 1);
  // 等两家后台复探都结束：Claude 探测进程已撤下；反重力在判定失败之后才关探测会话
  await until(() => d._t.activeProbeProcs.size === 0);
  await until(() => io.agyClosed === 1);
  const tools = await d.probeClaudeDefaultTools('claude', io.claudeBin);
  assert.equal(tools.ok, true);
  assert.deepEqual(tools.defaultTools, ['Read', 'Edit', 'Bash']);
  const agy = await d.probeAcpAvailableModes('agy', io.agyBin);
  assert.equal(agy.supportsAuto, true);
  assert.equal(fs.readFileSync(io.file, 'utf8'), before);
});

test('程序文件大小或修改时间变了：不用盘上结果，照旧等探测', async (t) => {
  const io = setup(t);
  await io.make().ensureAllProbed();
  // 只改修改时间
  const later = new Date(fs.statSync(io.claudeBin).mtimeMs + 60e3);
  fs.utimesSync(io.claudeBin, later, later);
  // 只改大小
  fs.appendFileSync(io.agyBin, '-new');
  io.claudeSpawns = 0; io.agySpawns = 0;
  io.gate = deferred();
  const d = io.make();
  let done = false;
  const p = d.ensureAllProbed().then(() => { done = true; });
  await until(() => io.claudeSpawns === 1 && io.agySpawns === 1);
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  assert.equal(done, false, '缓存失效时必须等探测');
  io.gate.release();
  await p;
  assert.equal(io.claudeSpawns, 1);
  assert.equal(io.agySpawns, 1);
  const st = fs.statSync(io.claudeBin);
  assert.equal(io.disk().entries[claudeKey(io)].stamp, `${st.size}:${st.mtimeMs}`);
});

test('探测失败不落盘；坏文件当空，照旧探测并写回好文件', async (t) => {
  const io = setup(t);
  io.claudeFail = true; io.agyFail = true;
  const d = io.make();
  await d.ensureAllProbed();
  assert.equal(d.getCachedClaudeToolsProbe('claude', io.claudeBin).ok, false);
  assert.equal((await d.probeAcpAvailableModes('agy', io.agyBin)).supportsAuto, false);
  assert.equal(fs.existsSync(io.file), false, '失败结果不写盘');

  fs.mkdirSync(path.dirname(io.file), { recursive: true });
  fs.writeFileSync(io.file, '{坏的 json');
  io.claudeFail = false; io.agyFail = false;
  io.claudeSpawns = 0; io.agySpawns = 0;
  const d2 = io.make();
  await d2.ensureAllProbed();
  assert.equal(io.claudeSpawns, 1);
  assert.equal(io.agySpawns, 1);
  assert.deepEqual(io.disk().entries[claudeKey(io)].value.defaultTools, ['Read', 'Edit', 'Bash']);

  // 结构不对的文件也当空
  fs.writeFileSync(io.file, JSON.stringify({ v: 1, entries: [1, 2] }));
  io.claudeSpawns = 0;
  const d3 = io.make();
  await d3.probeClaudeDefaultTools('claude', io.claudeBin);
  assert.equal(io.claudeSpawns, 1);
});

test('注入的 cliCaps 优先于盘上结果；不给落盘位置时不读不写', async (t) => {
  const io = setup(t);
  await io.make().ensureAllProbed();
  io.claudeSpawns = 0; io.agySpawns = 0;
  const d = io.make({ cliCaps: { claude: { defaultTools: ['Only'] }, agy: { supportsAuto: false } } });
  await d.ensureAllProbed();
  assert.deepEqual(d.getCachedClaudeToolsProbe('claude', io.claudeBin).defaultTools, ['Only']);
  assert.equal((await d.probeAcpAvailableModes('agy', io.agyBin)).supportsAuto, false);
  assert.equal(io.claudeSpawns, 0);
  assert.equal(io.agySpawns, 0);

  fs.rmSync(io.file);
  const d2 = io.make({ probeCacheFile: '' });
  await d2.ensureAllProbed();
  assert.equal(io.claudeSpawns, 1);
  assert.equal(io.agySpawns, 1);
  assert.equal(fs.existsSync(io.file), false);
});
