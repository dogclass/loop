'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const flow = require('../flow.js');
const makeAi = require('../ai.js');

for (const edition of ['personal','product','loop']) test(edition + ' 挑号开关按工具保存，自动单固定当前号，指定单保留账号', async t => {
  const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'acct-pick-')), CONF_DIR = path.join(HOME,'conf');
  t.after(() => fs.rmSync(HOME, { recursive: true, force: true, maxRetries: 5 }));
  const tools = ['codex','agy','claude'], slots = ['default','work'];
  const list = () => slots.map(slot => ({ slot, loggedIn: true }));
  const settings = { HOME, CONF_DIR, edition, loop: edition === 'loop', NAME_RE: /^[\w-]+$/,
    listSlotNames: () => slots, slotPaths: slot => ({ dir: path.join(HOME,'.claude-' + slot) }) };
  const ai = makeAi(settings);
  for (const tool of tools) fs.mkdirSync(ai.homeOf(tool,'work'), { recursive: true });
  const used = { default: 0, work: 45 }, seen = [];
  const windows = slot => { seen.push(slot); return { percent: used[slot] }; };
  const create = () => flow({ ...settings, getAi: () => ({ ...ai, list: async () => ({ accounts: list() }), duplicateMap: () => ({}),
    quota: async (_,slot) => ({ data: { five_hour: windows(slot), groups: [{ model: 'm', ...windows(slot) }] } }) }),
    listClaude: async () => list(), usage: async slot => ({ data: { five_hour: windows(slot) } }) }, { noTimers: true });
  const api = create(), call = (method, body) => api.handle('/flow/acct-pick',method,null,async () => body,'console');
  assert.deepEqual(await call('GET'), [200,Object.fromEntries(tools.map(tool => [tool,{ on: true, current: 'default' }]))]);
  for (const b of [{ tool: 'opencode', on: false },{ tool: 'agy', on: 'false' }]) assert.equal((await call('POST', b))[0],400);
  // 主控 agent（mcp，桥本身就有白名单）和飞书都不能替用户关掉自动挑号
  for (const source of ['mcp','feishu']) assert.equal((await api.handle('/flow/acct-pick','POST',null,async () => ({ tool: 'codex', on: false }),source))[0],403);
  for (const tool of tools) {
    await ai.handle('/ai/current','POST',null,async () => ({ tool, slot: 'work' }));
    const job = account => ({ id: tool, executor: tool, mode: 'write', pick: { level: 'heavy' }, model: 'm', log: '', account });
    assert.equal((await api._t.chooseAccount(job('auto'))).slot,'default');
    assert.equal((await call('POST',{ tool, on: false }))[0],200);
    assert.deepEqual((await create().handle('/flow/acct-pick','GET',null,null,'console'))[1][tool],{ on: false, current: 'work' });
    for (const account of ['auto','']) {
      seen.length = 0;
      assert.equal((await api._t.chooseAccount(job(account),false,false,'default')).slot,'work');
      assert.deepEqual([...new Set(seen)],['work']);
    }
    assert.equal((await api._t.chooseAccount(job('default'))).slot,'default');
    const rank = (await api.handle('/flow/account-rank','GET',new URLSearchParams({ executor: tool }),null,'mcp'))[1];
    assert.equal(rank.on,false); assert.equal(rank.current,'work');
    if (edition === 'loop' && tool !== 'agy') {
      const cool = b => api.handle('/flow/cool','POST',null,async () => b,'console');
      const [status,r] = await cool({ action: 'exhausted', tool, slot: 'default' });
      assert.equal(status,200); assert.ok(r.until > Date.now());
      assert.equal((await cool({ action: 'clear', key: tool + ':default' }))[0],200);
    }
    used.work = 100;
    await assert.rejects(api._t.quotaGate(job('auto'),true), /work.*额度/);
    used.work = 45;
    if (tool === 'codex') {
      const running = { ...job('auto'), useAcc: 'work' };
      assert.equal(await api._t.quotaSwitch(running,'Your workspace is out of credits'), false);
      assert.equal(running.useAcc,'work');
    }
    assert.equal((await call('POST',{ tool, on: true }))[0],200);
    assert.equal((await api._t.chooseAccount(job('auto'))).slot,'default');
  }
});

test('回环节点派单审批单固定实际账号，旧节点无法固定时停止', async t => {
  const HOME = fs.mkdtempSync(path.join(os.tmpdir(),'node-acct-pick-')), CONF_DIR = path.join(HOME,'conf');
  t.after(() => fs.rmSync(HOME,{ recursive: true, force: true, maxRetries: 5 }));
  let used = 30, current = 'work';
  const ai = { current: () => current, list: async () => ({ accounts: ['default','work'].map(slot => ({ slot, loggedIn: true })) }),
    quota: async (_,slot) => ({ data: { five_hour: { percent: slot === 'work' ? used : 0 } } }) };
  const api = flow({ HOME, CONF_DIR, getAi: () => ai, edition: 'loop', localControl: true }, { noTimers: true });
  await api.nodes.register({ action: 'add', name: 'local-pc' });
  const hello = accountSlots => api.nodes.handle('local-pc','/node/hello',{ v: 1, node: 'local-pc', version: '1', platform: process.platform,
    accountSlots, concurrency: 1, requiresApproval: true, projects: [{ id: 'demo', path: HOME, label: '项目' }], executors: [{ id: 'codex' }] });
  await hello(true);
  const create = account => api._t.create({ executor: 'codex', project: 'demo', model: 'test', prompt: '核对说明', account });
  await api.handle('/flow/acct-pick','POST',null,async () => ({ tool: 'codex', on: false }),'console');
  const j = await create('auto');
  const detail = (await api.handle('/flow/job','GET',new URLSearchParams({ id: j.id }),null,'console'))[1];
  assert.equal(detail.start.accountSlot,'work');
  used = 100; await assert.rejects(create(''),/work.*额度/);
  await hello(false);
  await assert.rejects(create('auto'),/旧节点/);
  // 旧节点连 default 也不能签入启动规格，固定挑号时不能静默绕开额度闸门。
  current = 'default';
  await assert.rejects(create('auto'),/旧节点/);
  api._t.saveNow();
});

test('关闭自动挑号后闲时取活也只使用当前号的重置窗口', async t => {
  const HOME = fs.mkdtempSync(path.join(os.tmpdir(),'idle-pick-')), CONF_DIR = path.join(HOME,'conf');
  t.after(() => fs.rmSync(HOME,{ recursive: true, force: true }));
  const now = Date.now();
  let time = now, used = 100, fetched = 0;
  t.mock.method(Date,'now',() => time);
  const ai = { current: () => 'work', list: async () => ({ accounts: ['work','other'].map(slot => ({ slot, loggedIn: true })) }),
    quota: async (_,slot) => ({ data: { five_hour: { percent: slot === 'work' ? used : 0, resetsAt: time + 600000 } } }) };
  const api = flow({ HOME, CONF_DIR, getAi: () => ai }, { noTimers: true, idleFetch: async () => {
    fetched++; return { ok: true, json: async () => [] };
  } });
  fs.writeFileSync(path.join(CONF_DIR,'idle-sources.json'),JSON.stringify({ repos: [{ repo: 'me/demo', cwd: HOME }],
    tokens: { me: require('crypto').randomBytes(12).toString('hex') } }));
  await api.handle('/flow/acct-pick','POST',null,async () => ({ tool: 'codex', on: false }),'console');
  await api._t.idleAutoTick(); assert.equal(fetched,0);
  used = 30; time += 3600000;
  await api._t.idleAutoTick(); assert.equal(fetched,1);
});
