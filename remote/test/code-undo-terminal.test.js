'use strict';
// 审计 L2-05：按轮 / 按文件撤销照旧不拦终端（M2 S1 裁定），只在前端带 checkTerminal 时先报「终端还在跑」；
// 用户三选一：先停掉再撤销（stopTerminal）/ 照样撤销（不带标记，和原来一样）/ 取消（不再发请求）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const { EventEmitter } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const createCodeSession = require('../code-session.js');
const phoneAccess = require('../../local/phone-access.js');

function mkTemp(t) {
  const base = process.env.VPSC_TEST_TMP || os.tmpdir();
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(base, 'vpsc-undo-term-')));
  t.after(() => fsp.rm(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 }));
  return dir;
}
const git = (cwd, ...args) => cp.execFileSync('git', args, { cwd, windowsHide: true }).toString('utf8').trim();

function setup(t) {
  const root = mkTemp(t);
  const home = path.join(root, 'home'), conf = path.join(root, 'conf'), repo = path.join(home, 'repo');
  for (const d of [home, conf, repo]) fs.mkdirSync(d, { recursive: true });
  git(repo, 'init', '-q');
  git(repo, 'config', 'user.name', 'tester');
  git(repo, 'config', 'user.email', 'tester@example.com');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a0\n');
  fs.writeFileSync(path.join(repo, 'b.txt'), 'b0\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'init');
  const script = path.join(root, 'fake-claude.js');
  fs.writeFileSync(script, `'use strict';
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('claude 2.1.331'); process.exit(0); }
if (args.includes('--help')) { console.log('--permission-mode default acceptEdits auto plan --permission-prompt-tool'); process.exit(0); }
const toolsIdx = args.indexOf('--tools');
if (toolsIdx >= 0 && args[toolsIdx + 1] === 'default') {
  console.log(JSON.stringify({ type: 'system', subtype: 'init', tools: ['Read', 'Write', 'Edit', 'Bash'] }));
  process.exit(0);
}
const p = fs.readFileSync(0, 'utf8');
const sid = 'sid-undo-term';
if (p.trim() === '/context') { console.log(JSON.stringify({ type: 'result', session_id: sid, total_cost_usd: 0, result: '' })); process.exit(0); }
if (p.includes('第一轮')) {
  fs.writeFileSync(path.join(process.cwd(), 'a.txt'), 'a1\\n');
  fs.writeFileSync(path.join(process.cwd(), 'b.txt'), 'b1\\n');
}
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: sid, model: 'claude-sonnet-5-5', tools: ['Write'] }));
console.log(JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: 50 }, content: [{ type: 'text', text: 'ok' }] } }));
console.log(JSON.stringify({ type: 'result', session_id: sid, total_cost_usd: 0.001 }));
`);
  const base = { HOME: home, CONF_DIR: conf, local: { env: {}, dirs: () => [repo] }, bins: { claude: { cmd: process.execPath, args: [script] } } };
  const api = cs => ({
    get: (p, q = {}) => cs.handle(p, 'GET', new URLSearchParams(q), async () => ({}), 'console'),
    post: (p, b = {}) => cs.handle(p, 'POST', new URLSearchParams(), async () => b, 'console'),
  });
  const read = f => fs.readFileSync(path.join(repo, f), 'utf8');
  return { root, home, conf, repo, base, api, read };
}

async function firstTurn(t, h) {
  const cs = createCodeSession(h.base);
  const { get, post } = h.api(cs);
  const [code, s] = await post('/flow/code/session', { action: 'send', executor: 'claude', cwd: h.repo, text: '第一轮' });
  assert.equal(code, 200, s.error);
  const idle = async () => { const [, d] = await get('/flow/code/session', { id: s.id }); return !d.running && d.turns.length === 1; };
  const end = Date.now() + 30000;
  while (!(await idle()) && Date.now() < end) await delay(10);
  assert.ok(await idle(), '第一轮没跑完');
  await cs.close();
  assert.equal(h.read('a.txt'), 'a1\n');
  return s.id;
}

// 本机终端：Windows 平台、终端窗口用假进程；停终端走注入的 killTree，由它触发进程退出，不靠等时间
function withLocalTerminal(t, h) {
  const terms = [], killed = [];
  const cs = createCodeSession({
    ...h.base,
    platformName: 'win32',
    spawn(cmd, args, opts) {
      assert.match(path.basename(String(cmd)), /^conhost\.exe$/i, '这里只该开终端窗口');
      const p = new EventEmitter();
      p.stdout = new EventEmitter(); p.stderr = new EventEmitter(); p.pid = 4300 + terms.length; p.kill = () => {};
      terms.push(p);
      return p;
    },
    killTree(pid) { killed.push(pid); const p = terms.find(x => x.pid === pid); setImmediate(() => p?.emit('exit', 0)); },
  });
  t.after(() => cs.close());
  return { cs, terms, killed, ...h.api(cs) };
}

test('终端开着：checkTerminal 只报信号不动文件；先停掉再撤销会停终端、补回对话后再撤；照样撤销和原来一样', async (t) => {
  const h = setup(t);
  const id = await firstTurn(t, h);
  const L = withLocalTerminal(t, h);
  const [oc, ob] = await L.post('/flow/code/session', { action: 'terminal', id });
  assert.equal(oc, 200, ob.error);
  assert.equal(ob.terminalOpen, true);

  // 信号：按轮、按文件都一样，文件一个不动
  let [, d] = await L.get('/flow/code/session', { id });
  for (const body of [{ action: 'revert-turn', turn: 1 }, { action: 'revert-file', path: 'b.txt', turn: 1 }]) {
    const [c, r] = await L.post('/flow/code/revert', { ...body, id, expectUpd: d.upd, checkTerminal: true });
    assert.equal(c, 200, r.error);
    assert.deepEqual(r, { terminalBusy: true, reverted: false, where: 'local', canStop: true, message: '终端还有命令在跑，撤销后它可能又改文件，要先停掉吗' });
  }
  assert.equal(h.read('a.txt'), 'a1\n');
  assert.equal(h.read('b.txt'), 'b1\n');
  assert.deepEqual(L.killed, []);

  // 先停掉再撤销：停的是这个会话的终端，停完终端占用解除，文件退回
  const [sc, sr] = await L.post('/flow/code/revert', { action: 'revert-file', id, path: 'b.txt', turn: 1, expectUpd: d.upd, stopTerminal: true });
  assert.equal(sc, 200, sr.error);
  assert.deepEqual(L.killed, [L.terms[0].pid]);
  assert.equal(h.read('b.txt'), 'b0\n');
  [, d] = await L.get('/flow/code/session', { id });
  assert.equal(d.terminalOpen, undefined, '终端已停');

  // 照样撤销：再开终端，不带标记的请求和原来一样直接撤，终端不动
  const [oc2] = await L.post('/flow/code/session', { action: 'terminal', id });
  assert.equal(oc2, 200);
  [, d] = await L.get('/flow/code/session', { id });
  assert.equal(d.terminalOpen, true);
  const [gc, gr] = await L.post('/flow/code/revert', { action: 'revert-turn', id, turn: 1, expectUpd: d.upd });
  assert.equal(gc, 200, gr.error);
  assert.equal(h.read('a.txt'), 'a0\n');
  assert.deepEqual(L.killed, [L.terms[0].pid], '照样撤销不停终端');
  [, d] = await L.get('/flow/code/session', { id });
  assert.equal(d.terminalOpen, true);
  L.terms[1].emit('exit', 0);
});

test('终端没开时 checkTerminal 一次就撤完；先停掉对没开的终端什么也不做', async (t) => {
  const h = setup(t);
  const id = await firstTurn(t, h);
  const L = withLocalTerminal(t, h);
  let [, d] = await L.get('/flow/code/session', { id });
  const [c, r] = await L.post('/flow/code/revert', { action: 'revert-file', id, path: 'a.txt', turn: 1, expectUpd: d.upd, checkTerminal: true });
  assert.equal(c, 200, r.error);
  assert.equal(r.terminalBusy, undefined);
  assert.equal(h.read('a.txt'), 'a0\n');
  [, d] = await L.get('/flow/code/session', { id });
  const [c2, r2] = await L.post('/flow/code/revert', { action: 'revert-turn', id, turn: 1, expectUpd: d.upd, stopTerminal: true });
  assert.equal(c2, 200, r2.error);
  assert.equal(h.read('b.txt'), 'b0\n');
  assert.deepEqual(L.killed, []);
});

test('节点终端：信号说明停不了；要求先停掉时回 409 不动文件；照样撤销仍照基线放行', async (t) => {
  const h = setup(t);
  const id = await firstTurn(t, h);
  const file = path.join(h.conf, 'flow', 'code-sessions', id + '.json');
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  raw.nodeTerm = { sid: 'sid-x', offset: 0, opened: false, cmd: 'claude --resume sid-x', at: Date.now() };
  fs.writeFileSync(file, JSON.stringify(raw));
  const cs = createCodeSession(h.base);
  t.after(() => cs.close());
  const { get, post } = h.api(cs);
  let [, d] = await get('/flow/code/session', { id });
  const [c, r] = await post('/flow/code/revert', { action: 'revert-turn', id, turn: 1, expectUpd: d.upd, checkTerminal: true });
  assert.equal(c, 200, r.error);
  assert.equal(r.terminalBusy, true);
  assert.equal(r.where, 'node');
  assert.equal(r.canStop, false);
  const [sc, sr] = await post('/flow/code/revert', { action: 'revert-turn', id, turn: 1, expectUpd: d.upd, stopTerminal: true });
  assert.equal(sc, 409);
  assert.equal(sr.code, 'TERMINAL_ON_NODE');
  assert.equal(h.read('a.txt'), 'a1\n');
  [, d] = await get('/flow/code/session', { id });
  const [gc, gr] = await post('/flow/code/revert', { action: 'revert-turn', id, turn: 1, expectUpd: d.upd });
  assert.equal(gc, 200, gr.error);
  assert.equal(h.read('a.txt'), 'a0\n');
});

test('手机：可以带 checkTerminal 先问，停终端只许在电脑上', () => {
  const q = new URLSearchParams();
  const ok = phoneAccess.authorize('/flow/code/revert', 'POST', q, { action: 'revert-turn', id: 'cs12345678', turn: 1, expectUpd: 5, checkTerminal: true }, {});
  assert.equal(ok.checkTerminal, true);
  assert.throws(() => phoneAccess.authorize('/flow/code/revert', 'POST', q, { action: 'revert-turn', id: 'cs12345678', turn: 1, checkTerminal: 'yes' }, {}));
  assert.throws(() => phoneAccess.authorize('/flow/code/revert', 'POST', q, { action: 'revert-file', id: 'cs12345678', path: 'a.txt', stopTerminal: true }, {}));
});
