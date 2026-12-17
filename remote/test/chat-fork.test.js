'use strict';
// UX-C ①b 主控对话「从此处分叉」：Claude 会话文件对得上就截会话文件换新会话号接上，对不上带对话记录
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const flowChat = require('../flow-chat.js');
const codeFork = require('../code-fork.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmpDirs = [];
after(async () => { for (const d of tmpDirs) await fs.promises.rm(d, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 }).catch(() => { /* 尽力清理 */ }); });

function harness() {
  const base = process.env.VPSC_TEST_TMP || os.tmpdir();
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(base, 'chat-fork-')));
  tmpDirs.push(dir);
  const home = path.join(dir, 'home'), conf = path.join(dir, 'conf'), proj = path.join(dir, 'proj');
  for (const d of [home, path.join(conf, 'flow'), proj]) fs.mkdirSync(d, { recursive: true });
  const runs = [];
  const spawn = (bin, args, opts) => {
    const p = new EventEmitter();
    p.stdout = new EventEmitter();
    p.stderr = new EventEmitter();
    p.kill = () => {};
    p.pid = 0;
    runs.push({ args, opts });
    const resume = args[args.indexOf('--resume') + 1];
    const sid = args.includes('--resume') ? resume : 'cl-sid-1';
    setImmediate(() => {
      p.stdout.emit('data', JSON.stringify({ type: 'system', subtype: 'init', session_id: sid, model: 'claude-opus-4-6' }) + '\n');
      p.stdout.emit('data', JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '答' + runs.length }] } }) + '\n');
      p.stdout.emit('data', JSON.stringify({ type: 'result', session_id: sid, result: '答' + runs.length, is_error: false }) + '\n');
      p.emit('exit', 0);
    });
    return p;
  };
  const chat = flowChat({
    HOME: home, CONF_DIR: conf, NAME_RE: /^[\w-]+$/, spawn, bin: 'fake-claude',
    getCfg: () => ({ chatAuto: false }),
    local: { env: { VPSC_LOCAL_CONTROL: '1', VPSC_CONF_DIR: conf }, dirs: () => [proj] },
  });
  const post = (b) => chat.handle('/flow/chat', 'POST', new URLSearchParams(), async () => b, 'console');
  const get = async (id) => (await chat.handle('/flow/chat', 'GET', new URLSearchParams({ id }), null, 'console'))[1];
  const waitDone = async (id) => {
    const end = Date.now() + 5000;
    while (Date.now() < end) { const d = await get(id); if (!d.running) return d; await sleep(15); }
    assert.fail('等待 Claude 轮次超时');
  };
  return { home, proj, runs, post, get, waitDone };
}

test('主控对话从此处分叉：留到这一轮、会话文件截断换新会话号接上；对不上带对话记录；原对话不动', async () => {
  const h = harness();
  const [c1, b1] = await h.post({ action: 'send', cwd: h.proj, text: '第一问' });
  assert.equal(c1, 200, b1.error);
  await h.waitDone(b1.id);
  await h.post({ action: 'send', id: b1.id, text: '第二问' });
  const src = await h.waitDone(b1.id);
  const users = src.msgs.filter((m) => m.role === 'user');
  assert.deepEqual(users.map((m) => m.sid), ['cl-sid-1', 'cl-sid-1'], '每轮记下会话号');
  const firstAns = src.msgs.find((m) => m.role === 'assistant');

  const logDir = path.join(h.home, '.claude', 'projects', codeFork.mangle(h.proj));
  fs.mkdirSync(logDir, { recursive: true });
  const row = (role, content) => JSON.stringify({ type: role, sessionId: 'cl-sid-1', message: { role, content } });
  fs.writeFileSync(path.join(logDir, 'cl-sid-1.jsonl'), [row('user', h.runs[0].args[1]), row('assistant', [{ type: 'text', text: '答1' }]), row('user', h.runs[1].args[1]), row('assistant', [{ type: 'text', text: '答2' }])].join('\n') + '\n');

  const [cf, fk] = await h.post({ action: 'fork', id: b1.id, n: firstAns.n });
  assert.equal(cf, 200, fk.error);
  assert.notEqual(fk.id, b1.id);
  assert.match(fk.sid, /^[0-9a-f-]{36}$/);
  assert.equal(fk.forkOf.id, b1.id);
  assert.match(fk.title, /^分叉 · /);
  const fd = await h.get(fk.id);
  assert.deepEqual(fd.msgs.filter((m) => m.role !== 'sys').map((m) => m.text), ['第一问', '答1']);
  assert.match(fd.msgs.at(-1).text, /对话原样接上/);
  assert.equal(fs.readFileSync(path.join(logDir, fk.sid + '.jsonl'), 'utf8').trim().split('\n').length, 2);
  assert.equal((await h.get(b1.id)).msgs.length, src.msgs.length, '原对话不动');

  await h.post({ action: 'send', id: fk.id, text: '分叉里问' });
  await h.waitDone(fk.id);
  const r = h.runs.at(-1).args;
  assert.equal(r[r.indexOf('--resume') + 1], fk.sid);
  assert.match(r[r.indexOf('-p') + 1], /^分叉里问\n\n【本轮状态】北京时间 [\d: -]+$/);

  // 会话文件没了（对不上）：新对话第一句带对话记录
  fs.rmSync(path.join(logDir, 'cl-sid-1.jsonl'));
  const lastAns = src.msgs.findLast((m) => m.role === 'assistant');
  const [, fb] = await h.post({ action: 'fork', id: b1.id, n: lastAns.n });
  assert.equal(fb.sid, '');
  assert.match((await h.get(fb.id)).msgs.at(-1).text, /没能原样接上（.*找不到.*）/);
  await h.post({ action: 'send', id: fb.id, text: '接着问' });
  await h.waitDone(fb.id);
  const r2 = h.runs.at(-1).args;
  assert.equal(r2.includes('--resume'), false);
  assert.match(r2[r2.indexOf('-p') + 1], /^之前的对话摘要：\n[\s\S]*分叉前的对话记录[\s\S]*第一问[\s\S]*第二问[\s\S]*\n\n用户本轮消息：\n接着问\n\n【本轮状态】/);

  assert.equal((await h.post({ action: 'fork', id: b1.id, n: 9999 }))[0], 404);
});
