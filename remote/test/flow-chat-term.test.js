'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { waitFor } = require('./helpers/wait-for.js');
const flowChat = require('../flow-chat.js');

function harness(t, platformName = 'win32') {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'claude-term-')));
  const conf = path.join(home, 'conf'), project = path.join(home, '项目 & 示例'), slot = 'fixture-slot';
  const account = path.join(home, '.claude-' + slot), projects = path.join(account, 'projects');
  for (const dir of [path.join(conf, 'flow'), project, projects]) fs.mkdirSync(dir, { recursive: true });
  const runs = [], text = '用户的 & 输入', bin = path.join(home, '应用 & 测试', 'claude.exe');
  const opts = { HOME: home, CONF_DIR: conf, NAME_RE: /^[\w-]+$/, platformName, bin,
    local: { env: { VPSC_LOCAL_CONTROL: '1', VPSC_CONF_DIR: conf }, dirs: () => [project] },
    spawn(command, args, options) {
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter(); proc.stderr = new EventEmitter();
      runs.push({ command, args, options, proc });
      return proc;
    } };
  const chat = flowChat(opts);
  const call = (action, b, source = 'console') => chat.handle('/flow/chat', 'POST', null, () => ({ ...b, action }), source);
  const get = async id => (await chat.handle('/flow/chat', 'GET', new URLSearchParams({ id })))[1];
  async function start() {
    const [code, c] = await call('send', { text, slot, cwd: project });
    assert.equal(code, 200, c.error);
    return c.id;
  }
  const sid = 'ae05c9d1-d8b2-4762-a93c-0efb30da237e';
  function ready() {
    runs[0].proc.stdout.emit('data', JSON.stringify({ type: 'system', subtype: 'init', session_id: sid }) + '\n');
    runs[0].proc.emit('exit', 0);
  }
  function log(dir = project.replace(/[^a-zA-Z0-9]/g, '-'), session = sid) {
    fs.mkdirSync(path.join(projects, dir), { recursive: true });
    return path.join(projects, dir, session + '.jsonl');
  }
  async function closed(id) {
    return waitFor(async () => {
      const c = await get(id);
      return !c.terminalOpen && c;
    }, { timeout: 5000, step: 10, message: '会话尚未交回' });
  }
  t.after(() => fs.promises.rm(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }));
  return { runs, opts, start, ready, call, get, closed, log, account, project, conf, slot, sid, text, bin };
}
const user = (content, extra) => JSON.stringify({ type: 'user', message: { content }, ...extra }) + '\n';

test('O1 Windows 开窗沿用 Claude 轮次的账号、cwd 和 MCP，窗口会话互斥', async t => {
  const h = harness(t), id = await h.start();
  h.ready();
  assert.equal((await h.get(id)).terminal, true);
  assert.equal((await h.call('terminal', { id }, 'mcp'))[0], 403);
  const [code, opened] = await h.call('terminal', { id });
  assert.equal(code, 200, opened.error); assert.equal(opened.terminalOpen, true);
  const [turn, term] = h.runs;
  assert.equal(path.basename(term.command), 'conhost.exe');
  assert.deepEqual(term.args.slice(0, 3), [h.bin, '--resume', h.sid]);
  assert.deepEqual(term.args.slice(3), turn.args.slice(turn.args.indexOf('--tools')));
  assert.deepEqual(term.options.env, turn.options.env);
  assert.equal(term.options.env.CLAUDE_CONFIG_DIR, h.account);
  assert.equal(term.options.cwd, h.project);
  assert.equal(term.options.windowsHide, false); assert.ok(!term.options.shell);
  assert.ok(!term.args.join(' ').includes(h.text)); assert.ok(!term.args.join(' ').includes(h.slot));
  assert.equal((await h.get(id)).terminalOpen, true);
  assert.deepEqual(await h.call('send', { id, text:'这里还不能发' }), [409, { error:'终端里还在聊，关了终端窗口再在这里发' }]);
  assert.equal((await h.call('terminal', { id }))[0], 409);
  const stop = await h.call('stop', { id }); assert.equal(stop[0],409); assert.match(stop[1].error,/关.*终端窗口/);
  assert.equal(h.runs.length, 2);
  term.proc.emit('exit', 0);
  assert.equal((await h.closed(id)).terminal, true);
  assert.equal((await h.call('send', { id, text:'回来继续' }))[0], 200);
  assert.ok(h.runs[2].args.includes(h.sid)); h.runs[2].proc.emit('exit', 0);
});

test('O1 非 Windows、无 sid、正在回复均不可打开', async t => {
  const h = harness(t, 'linux'), id = await h.start();
  h.ready(); assert.equal((await h.get(id)).terminal, false);
  assert.equal((await h.call('terminal', { id }))[0], 400);
  const w = harness(t), wid = await w.start();
  w.runs[0].proc.emit('exit', 0);
  assert.equal((await w.get(wid)).terminal, false); assert.equal((await w.call('terminal', { id:wid }))[0], 400);
  await w.call('send', { id:wid, text:'第二轮' });
  w.runs[1].proc.stdout.emit('data', JSON.stringify({ type:'system', session_id:w.sid }) + '\n');
  assert.equal((await w.get(wid)).terminal, false); assert.equal((await w.call('terminal', { id:wid }))[0], 400);
  w.runs[1].proc.emit('exit', 0); assert.equal(w.runs.length, 2);
});

test('O1 按字节追加用户、助手和工具行，跳坏行与其他 sid，落盘偏移且重复退出幂等', async t => {
  const h = harness(t), id = await h.start();
  h.ready();
  const file = h.log();
  fs.writeFileSync(file, user('已有的网页轮次'));
  fs.writeFileSync(h.log('另一目录'), user('同号备用文件，不应覆盖准确目录'));
  fs.writeFileSync(h.log(undefined, 'other'), user('另一个会话'));
  await h.call('terminal', { id });
  fs.appendFileSync(file, user('终端提问') + '{坏行}\n' +
    user([{ type:'text', text:'第二问' }, { type:'tool_result', content:'原始工具结果' }]) +
    user('不属于这一单', { sessionId:'other' }) +
    JSON.stringify({ sessionId:h.sid, type:'assistant', message:{ usage:{ input_tokens:7, cache_read_input_tokens:9 },
      content:[{ type:'text', text:'终端回答' }, { type:'tool_use', name:'mcp__flow__job_status', input:{ id:'demo' } }] } }) + '\n');
  h.runs[1].proc.emit('exit', 0); h.runs[1].proc.emit('exit', 0);
  const c = await h.closed(id);
  assert.equal(c.ctx, 16);
  assert.deepEqual(c.msgs.filter(m => m.via).map(m => [m.via,m.role,m.text]), [
    ['terminal','user','终端提问'], ['terminal','user','第二问'], ['terminal','assistant','终端回答'], ['terminal','tool','查任务 demo'],
  ]);
  assert.equal(c.msgs.at(-1).tool, 'job_status');
  const saved = await waitFor(() => {
    try {
      const item = JSON.parse(fs.readFileSync(path.join(h.conf, 'flow', 'chats.json')))[0];
      return item?.terminalOffset === fs.statSync(file).size ? item : null;
    } catch { return null; }
  }, { timeout: 5000, step: 10, message: '等待终端偏移落盘超时' });
  assert.equal(saved.terminalOffset, fs.statSync(file).size);
  await h.call('terminal', { id }); fs.appendFileSync(file, user('第二次开窗'));
  h.runs[2].proc.emit('exit', 0);
  assert.deepEqual((await h.closed(id)).msgs.slice(c.msgs.length).map(m => m.text), ['第二次开窗']);
});

test('O1 目录编码不匹配时只从唯一同号文件补录，歧义不猜', async t => {
  const h = harness(t), id = await h.start(); h.ready();
  await h.call('terminal', { id });
  const file = h.log('旧编码');
  fs.writeFileSync(file, user('唯一的记录'));
  h.runs[1].proc.emit('exit', 0);
  assert.equal((await h.closed(id)).msgs.at(-1).text, '唯一的记录');
  fs.writeFileSync(h.log('另一个旧编码'), user('冲突的记录'));
  await h.call('terminal', { id }); fs.appendFileSync(file, user('有歧义'));
  h.runs[2].proc.emit('exit', 0);
  assert.equal((await h.closed(id)).msgs.filter(m => m.via).length, 1);
});
test('O1 重启后从已存偏移补到窗口退出，坏行之前的网页历史不重放', async t => {
  const h = harness(t), id = await h.start();
  h.ready();
  const file = h.log(), previous = user('网页已入库');
  fs.writeFileSync(file,previous); await h.call('terminal',{id}); h.runs[1].proc.emit('exit',0);
  await h.closed(id);
  const store = path.join(h.conf,'flow','chats.json');
  const records = await waitFor(() => {
    try {
      const list = JSON.parse(fs.readFileSync(store));
      return list[0]?.terminalOffset === fs.statSync(file).size ? list : null;
    } catch { return null; }
  }, { timeout: 5000, step: 10, message: '等待终端偏移落盘超时' }), pid = 1234567;
  records[0].terminalPid = pid; fs.writeFileSync(store,JSON.stringify(records));
  fs.appendFileSync(file,'{坏行}\n' + user('重启前终端新增'));
  t.mock.method(process,'kill',(p,signal) => {
    assert.equal(p,pid); assert.equal(signal,0);
    throw Object.assign(Error('窗口已退出'),{code:'ESRCH'});
  });
  const reloaded = flowChat(h.opts);
  const get = async () => (await reloaded.handle('/flow/chat','GET', new URLSearchParams({id})))[1];
  let chat;
  for (let i = 0; i < 300; i++) { chat = await get(); if (!chat.terminalOpen) break; await delay(10); }
  assert.equal(chat.terminal,true);
  assert.deepEqual(chat.msgs.filter(m => m.via).map(m => m.text),['重启前终端新增']);
  await waitFor(() => {
    try { return JSON.parse(fs.readFileSync(store))[0]?.terminalOffset === fs.statSync(file).size; }
    catch { return false; }
  }, { timeout: 5000, step: 10, message: '等待重启后终端偏移落盘超时' });
  assert.equal(JSON.parse(fs.readFileSync(store))[0].terminalOffset,fs.statSync(file).size);
});

test('从 Claude Code 会话里起的控制台：网页轮和终端都不带父会话标记（带着终端不写会话记录，补不回来）', async t => {
  const leaked = { CLAUDECODE: '1', CLAUDE_CODE_CHILD_SESSION: '1', CLAUDE_CODE_SESSION_ID: 'parent', CLAUDE_CODE_MESSAGING_SOCKET: 'pipe', CLAUDE_CODE_ENTRYPOINT: 'cli', CLAUDE_PID: '1' };
  const kept = { CLAUDE_CODE_GIT_BASH_PATH: 'C:/Git/bin/bash.exe' };
  const before = { ...process.env };
  Object.assign(process.env, leaked, kept);
  t.after(() => { for (const k of Object.keys({ ...leaked, ...kept })) if (k in before) process.env[k] = before[k]; else delete process.env[k]; });
  const h = harness(t), id = await h.start();
  h.ready();
  const [code] = await h.call('terminal', { id });
  assert.equal(code, 200);
  for (const run of h.runs) {
    for (const k of Object.keys(leaked)) assert.ok(!(k in run.options.env), k);
    assert.equal(run.options.env.CLAUDE_CODE_GIT_BASH_PATH, kept.CLAUDE_CODE_GIT_BASH_PATH);
    assert.equal(run.options.env.CLAUDE_CONFIG_DIR, h.account);
  }
  h.runs[1].proc.emit('exit', 0);
  await h.closed(id);
});
