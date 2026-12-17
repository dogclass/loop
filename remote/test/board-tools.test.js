'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');

function bridge() {
  const sent = [], mod = { exports: {} }, file = require.resolve('../flow-mcp.js');
  const local = require('node:module').createRequire(file);
  let status = 200, reply = { list: [] };
  const http = { request(options, cb) {
    let body;
    const request = new EventEmitter();
    request.write = data => { body = JSON.parse(data); };
    request.end = () => {
      sent.push([options.method, options.path, body]);
      const response = Object.assign(new EventEmitter(), { statusCode: status });
      cb(response); response.emit('data', JSON.stringify(reply)); response.emit('end');
    };
    return request;
  } };
  const load = id => id === 'http' ? http : id === 'fs' ? { readFileSync: () => 'test' } : local(id);
  load.main = mod;
  const stdin = new EventEmitter();
  let receive;
  const stdout = { write: data => receive(JSON.parse(data).result) };
  vm.compileFunction(fs.readFileSync(file, 'utf8'), ['require', 'module', 'process'])(load, mod, { argv: [], env: {}, stdin, stdout });
  const rpc = (method, params) => new Promise(resolve => {
    receive = resolve;
    stdin.emit('data', JSON.stringify({ id: 1, method, params }) + '\n');
  });
  return { ...mod.exports, sent, rpc, respond(code, body) { status = code; reply = body; } };
}

test('主控工具保留原清单，看板工具校验参数并转发到既有接口', async () => {
  const { call, sent, rpc, respond } = bridge(), id = 'BD-1', version = { id, ifVersion: 2 };
  const cases = [
    ['list', { status: 'review', q: 'A & B', label: '页面' }, 'tickets', { status: 'bad' }],
    ['get', { id }, 'ticket', { id: 'no' }],
    ['create', { ifVersion: 0, title: '需求', cwd: '~/repo', waitFor: [id] }, 'tickets', { title: '需求', cwd: '~/repo' }],
    ['update', { ...version, waitFor: [] }, 'ticket', version],
    ['comment', { ...version, text: '/note 记下' }, 'ticket', { ...version, text: ' ' }],
    ['signals', {}, 'signals', { enabled: false }],
    ['members', {}, 'members', { name: '改名' }],
    ['wait', { ...version, kind: 'reply', who: 'master', deadline: 1800000000000 }, 'ticket', { ...version, kind: 'reply' }],
    ['unwait', { ...version, wakeId: 'W-1' }, 'ticket', version],
    ['move', { ...version, status: 'todo' }, 'ticket', { id, status: 'todo' }],
    ['assign', { ...version, assignee: { kind: 'executor', who: 'codex' } }, 'ticket', { ...version, assignee: { kind: 'executor' } }],
  ];
  const old = ['dispatch', 'executors', 'jobs', 'job_status', 'wait', 'control', 'pipes', 'templates', 'usage', 'handoff', 'lessons', 'rules', 'schedule'];
  const { tools } = await rpc('tools/list', {});
  assert.ok(tools.filter(t => t.name.startsWith('board_')).every(t => /主控不能点完成/.test(t.description) && /409.*board_get/.test(t.description)));
  assert.deepEqual(tools.map(t => t.name).sort(), [...old, ...cases.map(([s]) => 'board_' + s)].sort());
  for (const [action, args, path, bad] of cases) {
    const name = 'board_' + action, count = sent.length;
    await assert.rejects(call(1, name, bad));
    assert.equal(sent.length, count);
    assert.deepEqual(JSON.parse(await call(1, name, args)), { list: [] });
    const [method, target, body] = sent.at(-1), url = new URL(target, 'http://localhost');
    assert.equal(url.pathname, '/board/' + path);
    if (['list', 'get', 'members', 'signals'].includes(action)) {
      assert.equal(method, 'GET'); assert.deepEqual(Object.fromEntries(url.searchParams), args);
    } else {
      assert.equal(method, 'POST'); assert.deepEqual(body, action === 'create' ? args : { ...args, action });
    }
  }
  for (const [code, message] of [[403, '只有窗口能确认完成'], [409, '需求单版本已变，请刷新']]) {
    respond(code, { error: message });
    await assert.rejects(call(1, 'board_move', { ...version, status: 'done' }), { status: code, message });
    const result = await rpc('tools/call', { name: 'board_move', arguments: { ...version, status: 'done' } });
    assert.equal(result.isError, true); assert.equal(result._meta.status, code);
    assert.equal(result.content[0].text, message);
    assert.equal(sent.at(-1)[2].status, 'done');
  }
});

test('board_comment 转发四个 trigger，无效值不发请求', async () => {
  const { call, sent, rpc } = bridge();
  const tool = (await rpc('tools/list', {})).tools.find(t => t.name === 'board_comment');
  assert.match(tool.description, /主控名下的单不会因评论开运行/);
  const args = { id: 'BD-1', ifVersion: 1, text: '跟进' };
  for (const trigger of ['after', 'join', 'restart', 'none']) {
    await call(1, 'board_comment', { ...args, trigger });
    assert.equal(sent.at(-1)[2].trigger, trigger);
  }
  await assert.rejects(call(1, 'board_comment', { ...args, trigger: 'bad' }));
  assert.equal(sent.length, 4);
});

test('唤醒工具说明、互斥参数和只读队员；board_get 原样带回规则', async () => {
  const { call, rpc, respond, sent } = bridge();
  const { tools } = await rpc('tools/list', {});
  const desc = name => tools.find(t => t.name === name).description;
  assert.match(desc('board_wait'), /reply.*review.*children.*deadline.*5 分钟到 7 天.*at.*到期照样叫醒.*没发生/);
  assert.match(desc('board_members'), /只能读.*增改.*窗口/);
  const base = { id: 'BD-2', ifVersion: 1 };
  for (const bad of [{ kind: 'review', at: 5 }, { kind: 'at', at: 5, deadline: 10 }, { kind: 'children', who: 'person' },
    { kind: 'reply', who: 'invalid', deadline: 10 }, { kind: 'at', at: 5, note: '多'.repeat(501) }])
    await assert.rejects(call(1, 'board_wait', { ...base, ...bad }));
  assert.equal(sent.length, 0);
  const wakes = [{ id: 'W-2', status: 'waiting' }];
  respond(200, { id: base.id, wakes });
  assert.deepEqual(JSON.parse(await call(1, 'board_get', { id: base.id })).wakes, wakes);
});

test('waitFor 工具区分父单和上游，派单转发上游 id', async () => {
  const { call, sent, TOOLS } = bridge();
  for (const name of ['board_create', 'board_update']) {
    const tool = TOOLS.find(t => t.name === name);
    assert.match(tool.description, /parent.*属于哪个大单.*waitFor.*开工前要等谁/);
    assert.equal(tool.inputSchema.properties.waitFor.maxItems, 10);
    assert.ok(!Object.hasOwn(tool.inputSchema.properties, 'blocks'));
  }
  assert.equal(TOOLS.find(t => t.name === 'dispatch').inputSchema.properties.waitFor.maxItems, 5);
  await call(1, 'dispatch', { executor: 'codex', cwd: '~/repo', prompt: '测试', waitFor: ['mxa'], wait: false });
  assert.deepEqual(sent.at(-1)[2].waitFor, ['mxa']);
});

test('主控建改看板单和派单工具都能锁定验收文件', async () => {
  const { call, sent, TOOLS } = bridge(), lock = ['test/a.js'];
  for (const name of ['board_create', 'board_update', 'dispatch']) {
    const tool = TOOLS.find(t => t.name === name);
    assert.equal(tool.inputSchema.properties.lock.maxItems, 20);
    const args = name === 'dispatch' ? { executor: 'codex', prompt: '修复', wait: false } :
      name === 'board_create' ? { title: '测试', cwd: '~/repo', ifVersion: 0 } : { id: 'BD-1', ifVersion: 1 };
    if (name === 'dispatch') assert.match(tool.description, /先把会失败的验收测试提交进仓库，再派单并用 lock 锁住它们/);
    else assert.equal(tool.inputSchema.properties.verify.maxLength, 500);
    await call(1, name, { ...args, lock, verify: 'npm test' });
    assert.deepEqual(sent.at(-1)[2].lock, lock); assert.equal(sent.at(-1)[2].verify, 'npm test');
  }
});

test('主控 rules 工具可读候选、起草、列出和撤回，不能同意', async () => {
  const b = bridge(), tool = (await b.rpc('tools/list', {})).tools.find(t => t.name === 'rules');
  assert.match(tool.description, /不确定就别起草/);
  for (const action of ['candidates','list','draft','withdraw']) {
    await b.call(1, 'rules', { action, repo: '节点:项目', id: 'abc' });
    const [method, path, body] = b.sent.at(-1);
    if (['candidates','list'].includes(action)) {
      assert.equal(method, 'GET'); assert.equal(new URL(path, 'http://x').pathname, '/flow/rules');
      if (action === 'candidates') assert.equal(new URL(path, 'http://x').searchParams.get('repo'), '节点:项目');
    } else { assert.deepEqual([method,path,body.action], ['POST','/flow/rule-drafts',action]); }
  }
  await assert.rejects(b.call(1, 'rules', { action: 'approve' }));
});
