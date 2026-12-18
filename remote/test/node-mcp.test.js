'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { EventEmitter, once } = require('node:events');

function bridge(respond, argv = []) {
  const file = require.resolve('../flow-mcp.js'), mod = { exports: {} }, requireLocal = require('node:module').createRequire(file);
  const requests = [];
  function request(opts, cb) {
    const req = new EventEmitter(); let body;
    req.write = text => { body = JSON.parse(text); };
    req.end = () => {
      requests.push([opts.method, opts.path, body]);
      const response = Object.assign(new EventEmitter(), { statusCode: 200 });
      cb(response); response.emit('data', JSON.stringify(respond(opts.path, body))); response.emit('end');
    };
    return req;
  }
  const load = name => name === 'http' ? { request } : name === 'fs' ? { readFileSync: () => 'fixture' } : requireLocal(name);
  load.main = mod;
  const stdin = new EventEmitter(), replies = new EventEmitter();
  const proc = { stdin, stdout: { write: s => replies.emit('reply', JSON.parse(s).result) }, argv, env: {} };
  vm.compileFunction(fs.readFileSync(file, 'utf8'), ['require','module','process'])(load, mod, proc);
  const rpc = async (method, params) => {
    const response = once(replies, 'reply');
    stdin.emit('data', JSON.stringify({ id: 1, method, params }) + '\n');
    return (await response)[0];
  };
  return { mod, requests, rpc };
}

test('主控发现只读节点工具，派单原样转发节点、项目和子目录', async () => {
  const { mod, requests, rpc } = bridge((route, body) => body ? { id: 'job', title: '测试' } : { list: [{ name: 'vps' }] });
  const list = cursor => rpc('tools/list', { cursor });
  const first = await list(), next = await list(first.nextCursor), tools = [...first.tools, ...next.tools];
  assert.match(tools.find(t => t.name === 'flow_nodes').description, /只读/);
  assert.deepEqual(JSON.parse(await mod.exports.call(1, 'flow_nodes', {})), { list: [{ name: 'vps' }] });
  assert.deepEqual(requests[0].slice(0, 2), ['GET','/flow/nodes']);
  const spec = tools.find(t => t.name === 'dispatch').inputSchema;
  assert.ok(!spec.required.includes('cwd'));
  for (const key of ['node','project','subdir']) assert.equal(spec.properties[key].type, 'string');
  await mod.exports.call(2, 'dispatch', { executor:'cursor', prompt:'测试', node:'worker', project:'demo', subdir:'src', wait:false });
  const [method, route, body] = requests[1];
  assert.deepEqual([method,route,body.node,body.project,body.subdir], ['POST','/flow/jobs','worker','demo','src']);
});

test('根因库只读查询仅传搜索参数，原文不进输出存底', async () => {
  const list = [{ symptom: '跨月'.repeat(10000) }];
  const { mod, requests, rpc } = bridge(() => ({ list }));
  const first = await rpc('tools/list', {});
  const tool = (await rpc('tools/list', { cursor: first.nextCursor })).tools.find(t => t.name === 'rootcause');
  assert.equal(tool.annotations.readOnlyHint, true);
  assert.deepEqual(tool.inputSchema.properties.category.enum, require('../flow-verify.js').ROOT_CAUSES);
  const args = { repo: 'node:worker/demo', q: '日期 & 跨月', category: 'logic', limit: 2 };
  assert.deepEqual(JSON.parse(await mod.exports.call(1, 'rootcause', { ...args, action: 'forget' })), { list });
  assert.deepEqual(requests, [['GET', '/flow/rootcause?' + new URLSearchParams(args), undefined]]);
  const mobile = bridge(() => ({ list }), ['--feishu']);
  assert.equal((await mobile.rpc('tools/list', {})).tools.some(t => t.name === 'rootcause'), false);
  await assert.rejects(mobile.mod.exports.call(1, 'rootcause', args), /电脑控制台/);
  assert.deepEqual(mobile.requests, []);
});

test('主控手记可带适用范围，列表用中文带出范围和把握；用量表的数字另给，不混进周报正文', async () => {
  const scope = { exts: ['.css'], dirs: ['web'], platform: 'win32' };
  const mechByLevel = { light: { les: { y: { n: 5, bad: 1 }, n: { n: 6, bad: 2 } } } };
  const { requests, rpc } = bridge((route, body) => {
    if (route.startsWith('/flow/usage')) return { weeks: [{ label: '本周', text: '这周的分档统计', ex: { mechByLevel } }], monthText: '月账数字' };
    if (body) return { id: 'l1' };
    return { list: [{ id: 'l1', fp: 'abc', t: Date.now(), repo: '/repo', kind: 'lead', scope, conf: 0.65, text: '按钮焦点要明显' },
      { id: 'l2', fp: 'def', t: Date.now(), repo: '/repo', text: '旧的提醒' }] };
  });
  const schema = (await rpc('tools/list', {})).tools.find(t => t.name === 'lessons').inputSchema;
  assert.equal(schema.properties.scope.properties.exts.maxItems, 3);
  const call = (name, args) => rpc('tools/call', { name, arguments: args });
  const added = await call('lessons', { action: 'add', repo: '/repo', scope, text: '按钮焦点要明显' });
  assert.match(added.content[0].text, /已记下 l1/);
  assert.deepEqual(requests[0][2].scope, scope);
  const listed = await call('lessons', { action: 'list', repo: '/repo' });
  assert.match(listed.content[0].text, /l1 fp=abc \[\/repo\].*手记.*\.css.*web.*Windows.*把握 65%/);
  assert.match(listed.content[0].text, /l2 fp=def \[\/repo\].*旧的提醒.*范围不限.*把握 50%/);
  assert.doesNotMatch(listed.content[0].text, /指纹 abc/);
  const usage = await call('usage', { weeks: 3 });
  assert.equal(requests.at(-1)[1], '/flow/usage?weeks=3');
  assert.deepEqual(usage.structuredContent.weeks[0].mechByLevel, mechByLevel);
  assert.equal(usage.structuredContent.weeks[0].text, '这周的分档统计');
  assert.equal(usage.structuredContent.monthText, '月账数字');
  assert.equal(usage.structuredContent.text, usage.content[0].text);
  assert.match(usage.content[0].text, /这周的分档统计[\s\S]*月账数字/);
  assert.match(usage.structuredContent.text, /这周的分档统计[\s\S]*月账数字/);
  for (const r of [listed, usage]) assert.doesNotMatch(r.content[0].text, /scope|conf|level|mech/i);
});
