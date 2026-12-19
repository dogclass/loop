'use strict';
// 存底不卡对话 B / C（docs/acceptance/loop-snapshot-async.md）：写闸门、Claude 钩子脚本、会话里的先开聊后存底
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const cp = require('node:child_process');
const { Readable } = require('node:stream');

const gateMod = require('../code-write-gate.js');
const createCodeSession = require('../code-session.js');
const { createCodeDriver } = require('../code-driver.js');
const { waitFor } = require('./helpers/wait-for.js');

const tmpRoot = () => process.env.VPSC_TEST_TMP || os.tmpdir();
function mkTemp(t, prefix = 'vpsc-gate-') {
  fs.mkdirSync(tmpRoot(), { recursive: true });
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(tmpRoot(), prefix)));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 }));
  return dir;
}
function later() {
  let resolve, reject;
  const promise = new Promise((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
}
const git = (dir, ...args) => cp.execFileSync('git', args, { cwd: dir, stdio: 'ignore', windowsHide: true });

// ---------------------------------------------------------------- 闸门本身
test('闸门：pending 时写要等，开闸放行；跳过 / 失败也放行并带原因；停了不放', async () => {
  const seen = [];
  const g = gateMod.createGate({ onChange: (_g, why) => seen.push(why), timeoutMs: 0 });
  assert.equal(g.pending, true);
  const w = g.wait();
  assert.equal(g.waiting, 1);
  g.open();
  assert.deepEqual(await w, { go: true, state: 'open' });
  assert.equal(g.waiting, 0);
  assert.ok(seen.includes('wait') && seen.includes('release') && seen.includes('state'));
  assert.deepEqual(await g.wait(), { go: true, state: 'open' }, '开了以后直接放');
  assert.equal(g.calls, 2);

  const s = gateMod.createGate({ timeoutMs: 0 });
  const ws = s.wait();
  s.skip();
  assert.deepEqual(await ws, { go: true, state: 'skipped', code: 'skipped', reason: '这一轮先不存底' });
  assert.equal(s.signal.aborted, true, '不开闸的结束会中止后台');

  const f = gateMod.createGate({ timeoutMs: 0 });
  f.fail('磁盘满了');
  assert.equal((await f.wait()).code, 'failed');

  const a = gateMod.createGate({ timeoutMs: 0 });
  const wa = a.wait();
  a.abort();
  assert.equal((await wa).go, false);
  a.open();
  assert.equal(a.state, 'aborted', '结束后状态不再变');

  const c = gateMod.createGate({ timeoutMs: 0 });
  const ctrl = new AbortController();
  const wc = c.wait(ctrl.signal);
  ctrl.abort();
  assert.equal((await wc).go, false, '调用方取消就不等了');
  assert.equal(c.pending, true);
});

test('闸门：超时按失败放行；进度同一阶段只增不减，换阶段从头数', async () => {
  const g = gateMod.createGate({ timeoutMs: 30 });
  const keep = setInterval(() => {}, 1000); // 闸门的计时器不拖住进程（unref），测试里自己撑着
  const r = await g.wait();
  clearInterval(keep);
  assert.equal(r.go, true);
  assert.equal(r.code, 'timeout');
  assert.match(r.reason, /存底超过/);

  const p = gateMod.createGate({ timeoutMs: 0 });
  p.progress({ phase: 'scan', done: 5, total: 100 });
  p.progress({ phase: 'scan', done: 3, total: 100 });
  assert.equal(p.done, 5);
  p.progress({ phase: 'store', done: 2, total: 50 });
  assert.deepEqual([p.phase, p.done, p.total], ['store', 2, 50]);
  p.progress({ done: 80 });
  assert.equal(p.total, 80, '已存超过总数时总数跟上');
  const v = p.view();
  assert.equal(v.state, 'pending');
  assert.equal(typeof v.startedAt, 'number');
});

test('哪些调用要等：只读工具和只读命令放行，其余都等', () => {
  for (const n of ['Read', 'Grep', 'Glob', 'WebFetch', 'TodoWrite', 'Agent']) assert.equal(gateMod.needsGate(n, {}), false, n);
  for (const n of ['Write', 'Edit', 'NotebookEdit', 'mcp__x__y', '']) assert.equal(gateMod.needsGate(n, {}), true, n);
  const ro = ['ls -la', 'git status', 'git log --oneline -5', 'git diff HEAD~1', 'rg foo src | head -20', 'cat a.txt', 'Get-ChildItem', 'find . -name x'];
  for (const c of ro) assert.equal(gateMod.needsGate('Bash', { command: c }), false, c);
  const rw = ['rm -rf x', 'echo a > b', 'ls; rm x', 'git commit -m x', 'git -c core.x=1 status', 'git diff --output=x', 'find . -delete', 'cat $(rm x)',
    'ls && rm x', 'rg --pre ./x foo', 'npm test', 'git checkout .', 'cat a\nrm b', ''];
  for (const c of rw) assert.equal(gateMod.needsGate('Bash', { command: c }), true, JSON.stringify(c));
  assert.equal(gateMod.needsGate('PowerShell', { command: 'Remove-Item x' }), true);
  assert.equal(gateMod.acpNeedsGate('read'), false);
  assert.equal(gateMod.acpNeedsGate('edit'), true);
  assert.equal(gateMod.acpNeedsGate('execute'), true);
});

test('钩子配置：所有工具都过一遍脚本，路径带引号', () => {
  const st = gateMod.hookSettings({ node: 'C:\\Program Files\\nodejs\\node.exe', script: 'C:\\a b\\gate.js', cfgFile: 'C:\\t\\gate.json', win: true });
  const h = st.hooks.PreToolUse[0];
  assert.equal(h.matcher, '*');
  assert.equal(h.hooks[0].command, '"C:/Program Files/nodejs/node.exe" "C:/a b/gate.js" "C:/t/gate.json"');
  assert.ok(h.hooks[0].timeout >= 3600);
  assert.equal(gateMod.quoteArg("/x/it's", false), "'/x/it'\\''s'");
});

// 钩子脚本：跑在 Claude 的子进程里，这里直接调 hookMain 并假一个回环 /gate
async function runHook({ cfg, event, cfgFile }) {
  const out = { code: null, err: '' };
  await gateMod.hookMain({
    argv: [cfgFile || cfg],
    stdin: Readable.from([Buffer.from(JSON.stringify(event))]),
    stderr: { write: (s) => { out.err += s; } },
    exit: (c) => { out.code = c; },
    exitNow: (c) => { out.code = c; },
  });
  return out;
}

test('钩子脚本：只读直接放；要写的到 /gate 等，go 才放；连不上 / 被拒 / 读不到配置一律拦（退出码 2）', async (t) => {
  const dir = mkTemp(t);
  const hits = [];
  let answer = { go: true };
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      hits.push({ token: req.headers['x-code-gate-token'], url: req.url, body: JSON.parse(body) });
      res.writeHead(answer.status || 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(answer));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  const cfgFile = path.join(dir, 'gate.json');
  fs.writeFileSync(cfgFile, JSON.stringify({ url: `http://127.0.0.1:${srv.address().port}/gate`, token: 'tok1' }));

  let r = await runHook({ cfgFile, event: { tool_name: 'Read', tool_input: { file_path: 'x' } } });
  assert.equal(r.code, 0);
  assert.equal(hits.length, 0, '只读不打扰回环');

  r = await runHook({ cfgFile, event: { tool_name: 'Write', tool_use_id: 'w1', tool_input: { file_path: 'x', content: 'y'.repeat(10) } } });
  assert.equal(r.code, 0);
  assert.deepEqual(hits[0], { token: 'tok1', url: '/gate', body: { tool_name: 'Write', tool_use_id: 'w1', path: 'x' } }, '只带工具名、编号和要写的文件，不带内容');

  answer = { go: false, reason: '本轮已停止' };
  r = await runHook({ cfgFile, event: { tool_name: 'Bash', tool_input: { command: 'rm x' } } });
  assert.equal(r.code, 2);
  assert.ok(r.err.includes(gateMod.DENY_REASON) && r.err.includes('本轮已停止'));

  answer = { status: 403, go: true };
  r = await runHook({ cfgFile, event: { tool_name: 'Edit' } });
  assert.equal(r.code, 2, '状态码不是 200 不认 go');

  r = await runHook({ cfgFile: path.join(dir, 'missing.json'), event: { tool_name: 'Edit' } });
  assert.equal(r.code, 2);

  fs.writeFileSync(cfgFile, JSON.stringify({ url: 'http://127.0.0.1:1/gate', token: 'x' }));
  r = await runHook({ cfgFile, event: { tool_name: 'Edit' } });
  assert.equal(r.code, 2);
  assert.match(r.err, /连不上回环/);
});

// ---------------------------------------------------------------- 驱动：哪些能先开跑
test('gateSupport：Claude 要认 --settings；Codex / 反重力「自动」档退回先存底；计划档都行', (t) => {
  const conf = mkTemp(t);
  const mk = (claude) => createCodeDriver({ HOME: conf, CONF_DIR: conf, bins: { claude: process.execPath, codex: process.execPath, agy: process.execPath },
    cliCaps: { claude, codex: { appServer: true }, agy: {} } });
  const yes = mk({ supportsSettings: true });
  const no = mk({ supportsSettings: false });
  t.after(() => { yes.close(); no.close(); });
  assert.equal(yes.gateSupport('claude', 'ask').ok, true);
  assert.equal(yes.gateSupport('claude', 'auto').ok, true, 'Claude 的钩子不分档');
  assert.equal(no.gateSupport('claude', 'ask').ok, false);
  assert.equal(no.gateSupport('claude', 'plan').ok, true);
  assert.equal(yes.gateSupport('codex', 'auto-edit').ok, true);
  assert.equal(yes.gateSupport('codex', 'auto').ok, false);
  assert.equal(yes.gateSupport('agy', 'ask').ok, true);
  assert.equal(yes.gateSupport('agy', 'auto').ok, false);
});

// ---------------------------------------------------------------- 会话：先开聊，第一次写才等存底
// 假 Claude：认 --settings，写之前照真 Claude 的规矩跑 PreToolUse 钩子（退出码 2 = 拦下）
function makeGateClaude(dir) {
  const file = path.join(dir, 'gate-claude.js');
  fs.writeFileSync(file, `
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const args = process.argv.slice(2);
const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const getArg = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : ''; };
const prompt = fs.readFileSync(0, 'utf8');
if (process.env.GATE_CLAUDE_LOG) fs.appendFileSync(process.env.GATE_CLAUDE_LOG, JSON.stringify({ args }) + '\\n');
const settings = getArg('--settings');
function hook(tool, id, input) {
  if (!settings || prompt.includes('[NOHOOK]')) return { code: 0, err: '' };
  const cmd = JSON.parse(fs.readFileSync(settings, 'utf8')).hooks.PreToolUse[0].hooks[0].command;
  const r = cp.spawnSync(cmd, { shell: true, input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: tool, tool_use_id: id, tool_input: input }), encoding: 'utf8', windowsHide: true });
  return { code: r.status, err: r.stderr || '' };
}
emit({ type: 'system', subtype: 'init', session_id: 'gate-sid', model: 'claude-sonnet-5-5', cwd: process.cwd(), tools: ['Read', 'Write'] });
const target = path.join(process.cwd(), 'out.txt');
emit({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'r1', name: 'Read', input: { file_path: target } }] } });
const rr = hook('Read', 'r1', { file_path: target });
emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'r1', content: 'read:' + rr.code }] } });
// [WRITE]：用 Write 改（闸门看得到路径）；[SHELL]：用命令行改（看不到路径，存底没好就得等）
const shell = prompt.includes('[SHELL]');
if (prompt.includes('[WRITE]') || shell) {
  const tool = shell ? 'Bash' : 'Write';
  const input = shell ? { command: 'echo written > out.txt' } : { file_path: target, content: 'x' };
  emit({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'w1', name: tool, input } ] } });
  const h = hook(tool, 'w1', input);
  if (h.code === 0) fs.writeFileSync(target, 'written\\n');
  emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'w1', is_error: h.code !== 0, content: h.code === 0 ? 'ok' : h.err }] } });
  emit({ type: 'assistant', message: { content: [{ type: 'text', text: 'hook:' + h.code }] } });
} else {
  emit({ type: 'assistant', message: { content: [{ type: 'text', text: 'just read' }] } });
}
emit({ type: 'result', session_id: 'gate-sid', total_cost_usd: 0 });
`);
  return { cmd: process.execPath, args: [file] };
}

function harness(t, { settings = true, base = 'manual', grace = 0, executor = 'claude' } = {}) {
  const root = mkTemp(t);
  const home = path.join(root, 'home'), conf = path.join(root, 'conf'), bins = path.join(root, 'bins');
  const proj = path.join(home, 'proj');
  const stores = path.join(root, 'stores'); // 按文件记原样（J4）放这里，不落到盘根目录的 .loop-store
  for (const d of [home, conf, bins, proj, stores]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(proj, 'a.txt'), 'hello\n');
  const baseCalls = [];
  const ensureBase = (dir, { signal, onProgress } = {}) => {
    const d = later();
    baseCalls.push({ dir, d, signal, onProgress });
    if (base === 'now') d.resolve();
    if (base === 'fail') d.reject(Error('这台电脑没装 Git'));
    return d.promise.then(() => {
      git(dir, 'init', '-q'); git(dir, 'add', '-A');
      git(dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'base', '--allow-empty');
      return { hybrid: false };
    });
  };
  const cs = createCodeSession({
    HOME: home,
    CONF_DIR: conf,
    local: { env: { VPSC_LOCAL_CONTROL: '1' }, dirs: () => [proj] },
    bins: { claude: makeGateClaude(bins) },
    getNodes: () => [],
    sideChatAsk: async () => ({ answer: '', model: '', cost: 0 }),
    cliCaps: { claude: { supportsAuto: true, supportsPromptTool: true, supportsSettings: settings, defaultTools: ['Read', 'Write', 'Bash'], probed: true } },
    platformName: process.platform,
    autoBase: true,
    ensureBase,
    gateGraceMs: grace,
    snapStoreRoot: stores,
  });
  t.after(() => cs.close());
  const get = (p, q = {}) => cs.handle(p, 'GET', new URLSearchParams(q), async () => ({}), 'console');
  const post = (p, b = {}) => cs.handle(p, 'POST', new URLSearchParams(), async () => b, 'console');
  const detail = async (id) => (await get('/flow/code/session', { id }))[1];
  const idle = (id) => waitFor(async () => { const d = await detail(id); return !d.running ? d : null; }, { timeout: 20000, message: '这一轮没结束' });
  return { root, proj, conf, cs, get, post, detail, idle, baseCalls, executor };
}

test('先开聊：存底没好时读照常、写停在闸门上（显示等存底 + 进度）；存好后放行，这一轮能恢复', async (t) => {
  const h = harness(t);
  const [c, b] = await h.post('/flow/code/session', { action: 'send', executor: 'claude', cwd: h.proj, permMode: 'auto-edit', text: '[SHELL] 改一下' });
  assert.equal(c, 200, b.error);
  await waitFor(() => h.baseCalls.length === 1, '存底没开始');
  h.baseCalls[0].onProgress({ phase: 'store', done: 3, total: 10 });
  const waiting = await waitFor(async () => {
    const d = await h.detail(b.id);
    return d.activity?.state === 'waiting_snap' ? d : null;
  }, { timeout: 15000, message: '没卡在闸门上' });
  assert.equal(waiting.activity.label, '等存底完成才能改文件');
  assert.equal(waiting.snapProgress.state, 'pending');
  assert.equal(waiting.snapProgress.waiting, 1);
  assert.deepEqual([waiting.snapProgress.phase, waiting.snapProgress.done, waiting.snapProgress.total], ['store', 3, 10]);
  assert.equal(waiting.turns.at(-1).snapPending, true);
  assert.ok(waiting.turns.at(-1).steps.some((s) => s.tool === 'Read' && s.status !== 'running'), '读已经跑过了');
  assert.equal(fs.existsSync(path.join(h.proj, 'out.txt')), false, '存底没好前不写');

  h.baseCalls[0].d.resolve();
  const done = await h.idle(b.id);
  assert.equal(fs.readFileSync(path.join(h.proj, 'out.txt'), 'utf8'), 'written\n');
  const turn = done.turns.at(-1);
  assert.equal(turn.noSnap, undefined);
  assert.equal(turn.canRevert, true);
  assert.equal(done.snapProgress, undefined);
  assert.ok(done.msgs.some((m) => m.role === 'sys' && /存了一份底/.test(m.text)));
  assert.ok(done.msgs.some((m) => m.role === 'assistant' && m.text === 'hook:0'));

  const [rc, rr] = await h.post('/flow/code/revert', { action: 'revert-turn', id: b.id, turn: turn.n });
  assert.equal(rc, 200, rr.error);
  assert.equal(fs.existsSync(path.join(h.proj, 'out.txt')), false, '恢复原样');

  // 第二轮：文件夹已经是仓库，不再存底；宽限 0 时轮前快照也走闸门，照样能恢复
  const [c2, b2] = await h.post('/flow/code/session', { action: 'send', id: b.id, text: '[WRITE] 再改' });
  assert.equal(c2, 200, b2.error);
  const d2 = await h.idle(b.id);
  assert.equal(h.baseCalls.length, 1);
  assert.equal(d2.turns.at(-1).canRevert, true);
  assert.equal(d2.turns.at(-1).noSnap, undefined);
});

test('按文件记原样（J4）：首次存底没完成时，看得到路径的写先复制那一个文件就放行；恢复时整体存底之后再用单文件备份', async (t) => {
  const h = harness(t);
  fs.writeFileSync(path.join(h.proj, 'out.txt'), 'original\n');
  const [c, b] = await h.post('/flow/code/session', { action: 'send', executor: 'claude', cwd: h.proj, permMode: 'auto-edit', text: '[WRITE] 改一下' });
  assert.equal(c, 200, b.error);
  await waitFor(() => h.baseCalls.length === 1, '存底没开始');
  // 存底还没好：Write 不用等
  await waitFor(() => fs.readFileSync(path.join(h.proj, 'out.txt'), 'utf8') === 'written\n', { timeout: 15000, message: '看得到路径的写没直接放行' });
  const mid = await h.detail(b.id);
  assert.ok(mid.msgs.some((m) => m.role === 'assistant' && m.text === 'hook:0'));
  // 存底这时才完成（存进去的已经是改过的 out.txt）
  h.baseCalls[0].d.resolve();
  const done = await h.idle(b.id);
  const turn = done.turns.at(-1);
  assert.equal(turn.noSnap, undefined);
  assert.equal(turn.canRevert, true);
  const [rc, rr] = await h.post('/flow/code/revert', { action: 'revert-turn', id: b.id, turn: turn.n });
  assert.equal(rc, 200, rr.error);
  assert.deepEqual(rr.fromBackup, ['out.txt']);
  assert.equal(fs.readFileSync(path.join(h.proj, 'out.txt'), 'utf8'), 'original\n', '靠单文件备份恢复到改之前');
});

test('按文件记原样（J4）：这一轮结束时存底还没完成，靠单文件备份也能撤销（新建的文件删掉）', async (t) => {
  const h = harness(t);
  const [, b] = await h.post('/flow/code/session', { action: 'send', executor: 'claude', cwd: h.proj, permMode: 'auto-edit', text: '[WRITE] 新建' });
  const done = await h.idle(b.id);
  assert.equal(fs.readFileSync(path.join(h.proj, 'out.txt'), 'utf8'), 'written\n');
  const turn = done.turns.at(-1);
  assert.equal(turn.noSnap, undefined, '看得到路径的写都记了原样，不算「不能恢复」');
  assert.equal(turn.canRevert, true);
  const [rc, rr] = await h.post('/flow/code/revert', { action: 'revert-turn', id: b.id, turn: turn.n });
  assert.equal(rc, 200, rr.error);
  assert.equal(fs.existsSync(path.join(h.proj, 'out.txt')), false, '这一轮新建的删掉');
  h.baseCalls[0].d.resolve();
});

test('「这一轮先不存底」：卡住的写放行，这一轮标不能一键恢复；存底留给下一轮接着用', async (t) => {
  const h = harness(t);
  const [, b] = await h.post('/flow/code/session', { action: 'send', executor: 'claude', cwd: h.proj, permMode: 'auto-edit', text: '[SHELL] 改' });
  await waitFor(async () => (await h.detail(b.id)).activity?.state === 'waiting_snap', { timeout: 15000 });
  const [bad] = await h.post('/flow/code/session', { action: 'skip-snap', id: b.id, turn: 99 });
  assert.equal(bad, 409, '轮号不对不跳');
  const [sc, sb] = await h.post('/flow/code/session', { action: 'skip-snap', id: b.id, turn: 1 });
  assert.equal(sc, 200, sb.error);
  const done = await h.idle(b.id);
  assert.equal(fs.existsSync(path.join(h.proj, 'out.txt')), true);
  const turn = done.turns.at(-1);
  assert.deepEqual(turn.noSnap, { reason: 'skipped', text: '这一轮先不存底' });
  assert.equal(turn.canRevert, false);
  assert.ok(done.msgs.some((m) => m.role === 'sys' && m.text === '这一轮的改动不能一键恢复：这一轮先不存底'));
  const [again] = await h.post('/flow/code/session', { action: 'skip-snap', id: b.id });
  assert.equal(again, 409, '没在存底就不能跳');

  // 存底没被停：下一轮接着等同一份，存好后这一轮能恢复
  assert.equal(h.baseCalls[0].signal.aborted, false);
  const [, b2] = await h.post('/flow/code/session', { action: 'send', id: b.id, text: '[SHELL] 再来' });
  assert.ok(b2.id);
  await waitFor(async () => (await h.detail(b.id)).activity?.state === 'waiting_snap', { timeout: 15000 });
  assert.equal(h.baseCalls.length, 1, '同一个文件夹只跑一份存底');
  h.baseCalls[0].d.resolve();
  const d2 = await h.idle(b.id);
  assert.equal(d2.turns.at(-1).canRevert, true);
});

test('停止：卡在闸门上的写不放，后台存底一起停', async (t) => {
  const h = harness(t);
  const [, b] = await h.post('/flow/code/session', { action: 'send', executor: 'claude', cwd: h.proj, permMode: 'auto-edit', text: '[SHELL] 改' });
  await waitFor(async () => (await h.detail(b.id)).activity?.state === 'waiting_snap', { timeout: 15000 });
  const [sc] = await h.post('/flow/code/session', { action: 'stop', id: b.id });
  assert.equal(sc, 200);
  await h.idle(b.id);
  assert.equal(fs.existsSync(path.join(h.proj, 'out.txt')), false, '停了就不写');
  await waitFor(() => h.baseCalls[0].signal.aborted, '存底没停');
});

test('存底失败：这一轮照常跑完，说一句为什么不能一键恢复', async (t) => {
  const h = harness(t, { base: 'fail' });
  const [, b] = await h.post('/flow/code/session', { action: 'send', executor: 'claude', cwd: h.proj, permMode: 'auto-edit', text: '[WRITE] 改' });
  const done = await h.idle(b.id);
  assert.equal(fs.existsSync(path.join(h.proj, 'out.txt')), true);
  const turn = done.turns.at(-1);
  assert.equal(turn.noSnap.reason, 'failed');
  assert.equal(turn.canRevert, false);
  assert.ok(done.msgs.some((m) => m.role === 'sys' && /没能自动存底.*没装 Git/.test(m.text)));
});

test('钩子没生效（写了却没到 /gate）：这一轮标不能恢复，这个会话以后先存底再开跑', async (t) => {
  const h = harness(t);
  const [, b] = await h.post('/flow/code/session', { action: 'send', executor: 'claude', cwd: h.proj, permMode: 'auto-edit', text: '[WRITE][NOHOOK] 改' });
  const done = await h.idle(b.id);
  assert.equal(done.turns.at(-1).noSnap?.reason, 'hook');
  // 下一轮：同一会话退回「先存底再开跑」，存底没好就不发出去
  let settled = false;
  const sending = h.post('/flow/code/session', { action: 'send', id: b.id, text: '[WRITE] 再改' }).then((r) => { settled = true; return r; });
  await waitFor(async () => (await h.detail(b.id)).activity?.state === 'starting', { timeout: 15000 });
  assert.equal(settled, false);
  h.baseCalls[0].d.resolve();
  const [c2, b2] = await sending;
  assert.equal(c2, 200, b2.error);
  const d2 = await h.idle(b.id);
  assert.equal(d2.turns.at(-1).noSnap, undefined);
  assert.equal(d2.turns.at(-1).canRevert, true);
});

test('Claude 不认 --settings：退回先存底再开跑，进度写在启动阶段', async (t) => {
  const h = harness(t, { settings: false });
  let settled = false;
  const sending = h.post('/flow/code/session', { action: 'send', executor: 'claude', cwd: h.proj, permMode: 'auto-edit', text: '[WRITE] 改' })
    .then((r) => { settled = true; return r; });
  await waitFor(() => h.baseCalls.length === 1, '存底没开始');
  h.baseCalls[0].onProgress({ phase: 'store', done: 4, total: 9 });
  const list = await waitFor(async () => {
    const [, l] = await h.get('/flow/code/sessions');
    const s = l.list.find((x) => x.running);
    return s?.snapProgress ? s : null;
  }, { timeout: 15000, message: '列表里没带存底进度' });
  assert.equal(list.snapProgress.done, 4);
  assert.match(list.activity.label, /已存 4 \/ 共 9/);
  assert.equal(settled, false);
  h.baseCalls[0].d.resolve();
  const [c, b] = await sending;
  assert.equal(c, 200, b.error);
  const done = await h.idle(b.id);
  assert.equal(done.turns.at(-1).canRevert, true);
});

test('「这个文件夹不存底」：开着时每轮都标不能恢复、不存底；撤回后照常', async (t) => {
  const h = harness(t, { base: 'now', grace: 60000 }); // 机械盘上冷启动的 Git 也在宽限内
  const log = path.join(h.root, 'claude.log');
  process.env.GATE_CLAUDE_LOG = log;
  t.after(() => { delete process.env.GATE_CLAUDE_LOG; });
  const [, b] = await h.post('/flow/code/session', { action: 'send', executor: 'claude', cwd: h.proj, permMode: 'auto-edit', text: '[WRITE] 改' });
  let d = await h.idle(b.id);
  assert.equal(d.turns.at(-1).canRevert, true);
  const args = JSON.parse(fs.readFileSync(log, 'utf8').trim().split('\n').at(-1)).args;
  assert.equal(args.includes('--settings'), false, '宽限内存好了：闸门开着开跑，不带钩子');
  const [fc, fb] = await h.post('/flow/code/session', { action: 'folder-nosnap', id: b.id, on: true });
  assert.equal(fc, 200, fb.error);
  assert.equal(fb.folderNoSnap, true);
  await h.post('/flow/code/session', { action: 'send', id: b.id, text: '[WRITE] 再改' });
  d = await h.idle(b.id);
  assert.equal(d.turns.at(-1).noSnap?.reason, 'folder');
  assert.equal(d.turns.at(-1).canRevert, false);
  assert.ok(d.msgs.some((m) => m.text === '这一轮的改动不能一键恢复：这个文件夹设了「不存底」'));
  const saved = JSON.parse(fs.readFileSync(path.join(h.conf, 'flow', 'code-nosnap.json'), 'utf8'));
  assert.equal(saved.dirs.length, 1);
  await h.post('/flow/code/session', { action: 'folder-nosnap', id: b.id, on: false });
  await h.post('/flow/code/session', { action: 'send', id: b.id, text: '[WRITE] 第三轮' });
  d = await h.idle(b.id);
  assert.equal(d.folderNoSnap, undefined);
  assert.equal(d.turns.at(-1).noSnap, undefined);
  assert.equal(d.turns.at(-1).canRevert, true);
});

test('只读的一轮：存底没好也直接收尾，不提「不能恢复」，存底留给下一轮', async (t) => {
  const h = harness(t);
  const [, b] = await h.post('/flow/code/session', { action: 'send', executor: 'claude', cwd: h.proj, permMode: 'auto-edit', text: '看看' });
  const done = await h.idle(b.id);
  assert.equal(done.turns.at(-1).noSnap, undefined);
  assert.equal(done.msgs.some((m) => /不能一键恢复/.test(m.text)), false);
  assert.equal(h.baseCalls[0].signal.aborted, false);
  h.baseCalls[0].d.resolve();
});

test('闸门等待记录：第一次写记一次（等了 / 没等 / 按文件记原样），落定后 recordWait 写一行，waitStats 算中位数', async (t) => {
  let clock = 1000;
  const fired = [];
  const g = gateMod.createGate({ timeoutMs: 0, now: () => clock, onChange: (_g, why) => fired.push(why) });
  const p = g.wait();
  assert.deepEqual({ waited: g.first.waited, how: g.first.how, ms: g.first.ms }, { waited: true, how: 'wait', ms: undefined }, '还没落定');
  clock += 2500;
  g.open();
  await p;
  assert.equal(g.first.ms, 2500);
  assert.equal(g.first.state, 'open');
  await g.wait();
  assert.equal(fired.filter((w) => w === 'first').length, 1, '只记第一次');

  const open = gateMod.createGate({ timeoutMs: 0, now: () => clock });
  open.open();
  await open.wait();
  assert.deepEqual([open.first.waited, open.first.how, open.first.ms], [false, 'open', 0]);

  const b = gateMod.createGate({ timeoutMs: 0, now: () => clock });
  b.noteFirst(120.4);
  b.noteFirst(999);
  assert.deepEqual([b.first.how, b.first.ms, b.first.waited], ['backup', 120, true]);
  b.abort();

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-waits-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'sub', 'gate-waits.jsonl');
  assert.equal(gateMod.recordWait(file, gateMod.createGate({ timeoutMs: 0 })), false, '没写过文件不记');
  for (const x of [g, open, b]) assert.equal(gateMod.recordWait(file, x, { exec: 'claude' }), true);
  const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(rows.map((r) => [r.ms, r.waited, r.how, r.exec]), [[2500, true, 'wait', 'claude'], [0, false, 'open', 'claude'], [120, true, 'backup', 'claude']]);
  assert.ok(rows.every((r) => !('path' in r) && !('cwd' in r)), '不记路径');
  const st = gateMod.waitStats(rows);
  assert.deepEqual([st.turns, st.waitedTurns, st.medianMs, st.maxMs, st.waitedMedianMs], [3, 2, 120, 2500, 2500]);
  assert.deepEqual(st.how, { wait: 1, open: 1, backup: 1 });
  // 超过上限：旧的挪成 .1
  fs.writeFileSync(file, 'x'.repeat(gateMod.WAIT_LOG_MAX + 1));
  assert.equal(gateMod.recordWait(file, g), true);
  assert.ok(fs.existsSync(file + '.1'));
  assert.equal(fs.readFileSync(file, 'utf8').trim().split('\n').length, 1);
});
