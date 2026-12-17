'use strict';
const { gitRepo } = require('./helpers/git-fixture.js');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const flow = require('../flow.js');
const board = require('../board.js');
const { windowVerifier } = require('../window-proof.js');
const { testWindow } = require('./fixtures/window.js');
const { fixtureResult } = require('./helpers/fake-node.js');
const hash = text => createHash('sha256').update(text).digest('hex');
const core = { id:'core', title:'评分核心', keywords:['核心'], paths:['board-test-*.txt'], impact:true };
const grade = { id:'grade', title:'评分规则', keywords:['评分'], paths:['board-test-*.txt'], verify:['first','second'], remind:'双校验', risk:'改动评分' };

async function setup(t, rules, checks = {}, requiresApproval = false) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'board11-')), conf = path.join(home,'conf');
  const sign = testWindow(conf);
  const f = flow({ HOME:home, CONF_DIR:conf }, { noTimers:true, offlineExecutors:true });
  t.after(() => { f._t.saveNow(); fs.rmSync(home, { recursive:true, force:true }); });
  const call = (route, body, source = 'console', query = {}) => f.handle(route, body ? 'POST' : 'GET', new URLSearchParams(query), () => body, source);
  const post = (route, body) => f.nodes.handle('demo', '/node/' + route, body);
  const config = { version:1, remind:['原创'], rules, checks };
  const hello = async (raw = JSON.stringify(config)) => {
    const project = { id:'repo', label:'项目', path:'/display', redlines:{ text:raw, sha256:hash(raw) } };
    await post('hello', { v:1, node:'demo', version:'test', platform:'linux', concurrency:1, requiresApproval,
      projects:[project], executors:[{ id:'cursor', models:['test'] }] });
  };
  assert.equal((await call('/flow/nodes',sign({ action:'add',name:'demo' })))[0],200);
  await hello();
  const dispatch = args => call('/flow/jobs', { node:'demo', project:'repo', executor:'cursor', model:'test', prompt:'改动', mode:'write', pre_review:false, ...args });
  const create = async args => {
    const [code, data] = await dispatch(args); assert.equal(code,200,data.error); return data;
  };
  const poll = async () => (await post('poll',{ v:1, running:[] })).jobs[0];
  const result = (spec, fields) => post('result', { ...fixtureResult(spec), ...fields });
  const detail = async id => (await call('/flow/job', null,'console',{ id }))[1];
  const action = (body, source = 'console') => call('/flow/action',body,source);
  const approveStart = async id => {
    const { start } = await detail(id);
    const specHash = require('../node-proto.js').specHash(start);
    assert.equal((await action(sign({ action:'node-approve',id,specHash })))[0],200);
  };
  return { home, f, sign, hello, config, dispatch, create, poll, result, detail, action, approveStart, call, job:id => f._t.jobs().find(j => j.id === id) };
}

test('无效 hello 规则使派单失败；真快照预挂、实际补挂、去重和三种批准来源', async t => {
  const a = await setup(t,[grade, core]);
  for (const text of ['{','{"version":0}', JSON.stringify({ version:1,rules:[{ ...grade,verify:1 }] })]) {
    await a.hello(text);
    const [code, error] = await a.dispatch(); assert.equal(code,400); assert.match(error.error,/红线规则文件不合法/);
  }
  await a.hello();
  const j = await a.create({ prompt:'调整评分',verify:'first',save_verify:true });
  const spec = await a.poll(); assert.deepEqual(spec.redVerify,['second']); assert.match(spec.prompt,/本仓库红线\n原创\n双校验/);
  await a.hello('{"version":1}');
  await a.result(spec, { verifies:[{ code:0,out:'',at:1 }], redResults:[{ cmd:'second',rule:'grade',code:0,out:'done' }] });
  const d = await a.detail(j.id);
  assert.deepEqual(d.redlines.pre,['grade']); assert.deepEqual(d.redlines.actual,['grade','core']);
  assert.equal(d.redlines.sha256,spec.redSha256); assert.equal(d.status,'awaiting');
  assert.match(d.risk.join(' '),/要求先交影响面说明/);
  assert.ok(!d.risk.some(x => x.includes('临时') || x.includes('没跑完')));
  for (const source of ['feishu','mcp']) assert.equal((await a.action({ id:j.id,action:'approve',sha256:d.sha256 },source))[0],403);
  assert.equal((await a.action(a.sign({ id:j.id,action:'approve',sha256:d.sha256 })))[0],200);
});

test('运行后补挂；缺报告加风险；节点硬挡也不能用窗口签名放行', async t => {
  const a = await setup(t,[grade],{ noNewDeps:true });
  const j = await a.create();
  const spec = await a.poll(); assert.deepEqual(spec.redVerify,[]);
  await a.result(spec, { redChecks:['触犯红线「零依赖」：新增运行时依赖 demo'] });
  const d = await a.detail(j.id);
  assert.deepEqual(d.redVerify,['first','second']); assert.match(d.log,/补挂红线验收：规则 评分规则/);
  assert.ok(d.risk.includes('红线验收没跑完：second'));
  const [status, data] = await a.action(a.sign({ id:j.id,action:'approve',sha256:d.sha256 }));
  assert.equal(status,403); assert.match(data.error,/红线硬挡/);
});

test('节点影响面只读、窗口签说明、再次签允许开跑，返工继承快照和说明', async t => {
  const a = await setup(t,[core],{},true);
  const j = await a.create({ prompt:'调整核心' });
  assert.equal(j.status,'awaiting-impact'); assert.equal(await a.poll(),undefined);
  const childId = a.job(j.id).impactChild; await a.approveStart(childId);
  const child = await a.poll(); assert.equal(child.mode,'read'); assert.match(child.prompt,/分四节/);
  const text = '一 函数\n二 题号\n三 验证\n四 回退';
  await a.result(child,{ answer:text });
  const d = await a.detail(j.id); assert.equal(d.impact.by,childId); assert.equal(d.impact.text,text);
  for (const source of ['feishu','mcp','console']) assert.equal((await a.action({ id:j.id,action:'impact-approve' },source))[0],403);
  const approve = { id:j.id,action:'impact-approve',sha256:hash(text) };
  assert.equal((await a.action({ ...a.sign(approve),sha256:hash('旧说明') }))[0],403);
  assert.equal((await a.action(a.sign(approve)))[1].status,'awaiting-start');
  await a.approveStart(j.id);
  const spec = await a.poll(); assert.equal(spec.impactSha256,hash(text));
  assert.ok(spec.prompt.endsWith(text + '\n超出这份说明的改动先停下在回复里说明。'));
  await a.result(spec);
  assert.ok(!(await a.detail(j.id)).risk.some(x => x.includes('先交影响面')));
  await a.hello('{');
  const [code, rw] = await a.action({ action:'rework',id:j.id,note:'缩小改动' });
  assert.equal(code,200,rw.error); assert.equal(rw.status,'awaiting-start');
  const next = await a.detail(rw.id); assert.deepEqual(next.impact,(await a.detail(j.id)).impact);
  assert.equal(next.redlines.sha256,spec.redSha256);
});

test('影响面三轮、重写意见、取消、过期、子单失败和凭据', async t => {
  const a = await setup(t,[core]);
  for (const outcome of ['rewrite','cancel','expire','secret','failed','childCancel']) {
    const j = await a.create({ prompt:'核心改动' });
    if (outcome === 'childCancel') {
      await a.action({ action:'cancel',id:a.job(j.id).impactChild });
      assert.equal(a.job(j.id).error,'影响面说明没写出来'); continue;
    }
    for (let i = 0; i < (outcome === 'rewrite' ? 3 : 1); i++) {
      const spec = await a.poll(); if (i) assert.match(spec.prompt,/重写意见：具体题号/);
      await a.result(spec,{ answer:outcome === 'secret' ? 'password=example-fixture' : '具体说明',
        ...(outcome === 'failed' && { status:'failed',error:'子单中断' }) });
      if (outcome === 'rewrite') {
        const reply = await a.action(a.sign({ action:'impact-rewrite',id:j.id,sha256:hash('具体说明'),note:'具体题号' }));
        assert.equal(reply[0],200,reply[1].error);
      }
    }
    if (outcome === 'cancel') await a.action(a.sign({ action:'impact-cancel',id:j.id }));
    if (outcome === 'expire') { a.job(j.id).impact.at -= 7 * 864e5; await a.f._t.impactTick(); }
    const d = await a.detail(j.id);
    assert.equal(d.status,['cancel','expire'].includes(outcome) ? 'cancelled' : 'failed',outcome);
    if (outcome === 'secret') {
      assert.match(d.error,/影响面说明里像有凭据/); assert.equal(d.impact,null);
      assert.equal((await a.detail(a.job(j.id).impactChild)).answer,'');
    }
    if (outcome === 'expire') assert.match(d.log,/7 天/);
  }
});

test('看板自动合入仍须人工完成；清单随运行落盘、签名绑定并写时间线', async t => {
  const conf = fs.mkdtempSync(path.join(os.tmpdir(),'red-board-'));
  const jobs = [], sign = testWindow(conf);
  const api = board({ dir:path.join(conf,'board'), projectDir:d => d, executors:['cursor'], jobs:() => jobs,
    verifyWindow:windowVerifier(conf), create:(fields,opts) => {
      const j = { ...fields,...opts,id:'run', status:'queued' }; jobs.push(j); return j;
    } });
  t.after(() => { api.close(); fs.rmSync(conf,{ recursive:true,force:true }); });
  const post = (route, b) => api.handle('/board/' + route,'POST',new URLSearchParams(),() => b,'console');
  const [, ticket] = await post('tickets',{ title:'测试',cwd:conf,ifVersion:0,assignee:{kind:'executor',who:'cursor'} });
  await post('ticket',{ id:ticket.id,action:'move',status:'todo',ifVersion:ticket.version });
  const [j] = jobs;
  Object.assign(j,{ status:'applied',files:[],redlines:{ actual:['ui'],rules:[{ id:'ui',done:['走查','看截图','走查'] }] } });
  await api.onRun(j); jobs.length = 0;
  const [, d] = await api.handle('/board/ticket','GET',new URLSearchParams({id:ticket.id}),null,'console');
  assert.equal(d.status,'review'); assert.deepEqual(d.doneChecks,['走查','看截图']);
  const move = { action:'move',status:'done',id:d.id,ifVersion:d.version };
  const missing = await post('ticket',sign({ ...move,doneChecks:['走查'] }));
  assert.equal(missing[0],403); assert.match(missing[1].error,/还有确认项没勾：看截图/);
  assert.equal((await post('ticket',{ ...sign(move),doneChecks:d.doneChecks }))[0],403);
  const done = await post('ticket',sign({ ...move,doneChecks:d.doneChecks }));
  assert.equal(done[1].status,'done'); assert.match(done[1].comments.at(-1).text,/完成前确认：走查 ✓、看截图 ✓/);
});

test('VPS 真副本按基线验收、环境错误停下，合批沿用派单时两张单的命中', { skip:process.platform !== 'linux' }, async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(),'red-vps-')), conf = path.join(home,'conf');
  const f = flow({ HOME:home, CONF_DIR:conf }, { offlineExecutors:true,noTimers:true });
  t.after(() => { f._t.saveNow(); fs.rmSync(home,{ recursive:true,force:true }); });
  const q = new URLSearchParams();
  const [, status] = await f.handle('/flow/status','GET',q,null,'console');
  if (!status.isolation.ok) return t.skip(status.isolation.reason);
  const cwd = path.join(home,'repo'), bin = path.join(home,'.local/bin');
  fs.mkdirSync(bin,{ recursive:true }); fs.mkdirSync(path.join(cwd,'.vpsc'),{ recursive:true });
  fs.writeFileSync(path.join(bin,'cursor-agent'),[
    '#!/bin/sh', 'set -eu', '[ "$1" = "-p" ] || exit 0',
    'for arg do prompt=$arg; done', 'case "$prompt" in',
    '*请修好*) case "$prompt" in *红线验收*grading*修好*) echo fixed > grade ;; *) exit 2 ;; esac ;;',
    '*) echo edit > grade ;; esac',
    `case "$prompt" in *加依赖*) mkdir -p packages/a; echo '{"dependencies":{"abc":"1"}}' > packages/a/package.json ;; esac`,
    'echo "{}" > .vpsc/redlines.json',
    'echo 完成',
  ].join('\n'),{ mode:0o700 });
  const first = 'echo main >> .order', second = 'test "$(tail -1 .order)" = main && echo red >> .order', third = 'grep -qx fixed grade';
  const policy = { version:1, rules:[
    { id:'order',title:'顺序',keywords:['预挂'],verify:[first,second] },
    { id:'grading',title:'评分',paths:['grade'],verify:[second,third] },
    { id:'late',title:'另一张',keywords:['第二张'],verify:['echo second-job'] },
  ] };
  const ruleFile = path.join(cwd,'.vpsc/redlines.json'), writePolicy = value => fs.writeFileSync(ruleFile,JSON.stringify(value));
  gitRepo(cwd, { '.gitignore': '.order\n', '.vpsc/redlines.json': JSON.stringify(policy) },
    { message: 'fixture', name: 'fixture', emailUser: 'f' });
  f.cfg().verify[cwd] = first;
  const dispatch = async (prompt, batch = false) => {
    const [code, data] = await f.handle('/flow/jobs','POST',q,() => ({ cwd,executor:'cursor',model:'manual',
      prompt,mode:'write',batch,pre_review:false,retries:1 }),batch ? 'mcp' : 'console');
    assert.equal(code,200,data.error); return f._t.jobs().find(j => j.id === data.id);
  };
  const until = async j => {
    const until = Date.now() + 30000;
    while (!j.endedAt && Date.now() < until) await new Promise(r => setTimeout(r,20));
    assert.ok(j.endedAt,j.log);
  };
  const j = await dispatch('预挂');
  await until(j); assert.equal(j.status,'awaiting',j.log); assert.equal(j.round,2);
  assert.deepEqual(j.redVerify,[second,third]); assert.deepEqual(j.redResults.map(v => v.code),[0,0]);
  assert.match(j.log,/补挂红线验收：规则 评分/); assert.match(j.curPrompt,/红线验收「grading」/);
  assert.ok(j.risk.includes('红线：改了红线规则文件')); assert.match(j.risk.join(' '),/改了受保护的文件：.vpsc/);
  assert.ok(!j.risk.some(x => x.includes('临时'))); assert.deepEqual(JSON.parse(fs.readFileSync(ruleFile)),policy);

  const envCmd = 'exit 127';
  writePolicy({ version:1,rules:[{ id:'missing',title:'环境',paths:['grade'],verify:[envCmd,'echo later'] }] });
  const env = await dispatch('运行'); await until(env);
  assert.equal(env.status,'failed',env.log); assert.equal(env.round,1); assert.equal(env.triage,'env');
  for (const cmd of [envCmd,'echo later']) assert.ok(env.risk.includes('红线验收没跑完：' + cmd));

  writePolicy({ version:1,checks:{ noNewDeps:true } });
  const deps = await dispatch('加依赖'); await until(deps);
  assert.deepEqual(deps.redChecks,['触犯红线「零依赖」：新增运行时依赖 abc']);
  const sign = testWindow(conf);
  const [denied] = await f.handle('/flow/window-action','POST',q,() => sign({ action:'approve',id:deps.id,sha256:deps.sha256 }),'client');
  assert.equal(denied,403);

  writePolicy(policy);
  const a = await dispatch('预挂',true), b = await dispatch('第二张',true);
  const stamp = a.redlines.sha256; assert.ok(a.batchUntil && b.batchUntil);
  writePolicy({ version:2 });
  a.batchUntil = b.batchUntil = Date.now() - 1;
  await f._t.batchTick();
  const merged = f._t.jobs().find(j => j.id === a.batchedInto);
  assert.ok(merged); await until(merged); assert.equal(merged.status,'awaiting',merged.log);
  assert.equal(merged.redlines.sha256,stamp); assert.deepEqual(merged.redlines.pre,['order','late']);
  assert.deepEqual(merged.redVerify,[second,'echo second-job',third]);
});

test('级联返工用原单规则，验收失败命令随补丁进入升级提示', async t => {
  const a = await setup(t,[grade]);
  const j = await a.create({ prompt:'评分',verify:'first',save_verify:true });
  const current = a.job(j.id);
  current.cascade = { target:'mid', upgrades:0 }; current.pick.level = 'light';
  const spec = await a.poll();
  await a.hello('{');
  // 推迟事件写入，核对升档回执返回时通知已经落盘。
  const events = path.join(a.home, 'conf/events.jsonl'), append = fs.appendFile;
  t.mock.method(fs, 'appendFile', (file, ...args) =>
    file === events ? setImmediate(() => append(file, ...args)) : append(file, ...args));
  await a.result(spec,{ verifies:[{code:0,out:'ok',at:1}],redResults:[{ cmd:'second',rule:'grade',code:1,out:'缺少校验' }] });
  const n = a.job(current.cascadeNext); assert.ok(n,current.log);
  assert.ok(fs.existsSync(events) && fs.readFileSync(events, 'utf8').includes('已升档续做 → ' + n.id), '升档回执先于事件落盘');
  assert.equal(n.redlines.sha256,spec.redSha256); assert.deepEqual(n.redVerify,['second']);
  const next = await a.poll(); assert.match(next.prompt,/红线验收「grade」[\s\S]*second[\s\S]*缺少校验/);
});

test('看板标签参与预匹配，坏规则进需要你处理，确认后恢复正确的运行状态', { skip:process.platform === 'win32' }, async t => {
  const a = await setup(t,[{ ...core, verify: ['first'] }]);
  const cwd = path.join(a.home,'board-repo'); fs.mkdirSync(cwd);
  const member = { action:'create', name:'本机', executor:'cursor', node:'demo', project:'repo', model:'test' };
  assert.equal((await a.call('/board/members',member))[0],200);
  const ticket = async () => {
    const [, added] = await a.call('/board/tickets',{ title:'调整题库',labels:['核心'],mode:'write',cwd,ifVersion:0,
      assignee:{ kind:'executor',who:'cursor',member:'本机' } });
    const [code, b] = await a.call('/board/ticket',{ action:'move',status:'todo',id:added.id,ifVersion:added.version });
    assert.equal(code,200,b.error); return b;
  };
  await a.hello('{');
  const blocked = await ticket();
  assert.equal(blocked.status,'blocked'); assert.match(blocked.comments.at(-1).text,/红线规则文件不合法/);
  assert.ok((await a.call('/board/needs'))[1].needs.some(x => x.id === blocked.id));
  await a.hello();
  const b = await ticket(), id = b.runs.at(-1).id;
  assert.equal(b.runs.at(-1).status,'awaiting-impact');
  assert.ok((await a.call('/board/needs'))[1].needs.some(x => x.id === b.id && x.why.includes('确认影响面')));
  const child = await a.poll(); await a.result(child,{ answer:'检查函数和回退办法' });
  const phone = (await a.call('/board/ticket',null,'feishu',{ id:b.id }))[1];
  assert.equal(phone.lastRun.status,'awaiting-impact'); assert.ok(phone.needsPerson);
  const reply = await a.action(a.sign({ action:'impact-approve',id,sha256:hash('检查函数和回退办法') }));
  assert.equal(reply[0],200,reply[1].error);
  const after = (await a.call('/board/ticket',null,'console',{ id:b.id }))[1];
  assert.equal(after.runs.at(-1).status,'queued');
  assert.ok(!(await a.call('/board/needs'))[1].needs.some(x => x.id === b.id));
});

test('任务详情展示结果、影响面操作和硬挡，看板只提交实际勾选的清单', async () => {
  const vm = require('node:vm'), sent = [], notices = [], checked = [true,false];
  const ctx = vm.createContext({ ACTS:{}, Element:class {}, document:{ addEventListener() {} },
    store:{ get:(_k,v) => v }, esc:s => String(s ?? '').replace(/</g,'&lt;'), setInterval() {}, setTimeout() {}, clearTimeout() {},
    $:selector => ({ checked: checked[Number(selector.match(/done(\d+)/)?.[1])], addEventListener() {} }),
    ask:async (_title,{fields}) => { assert.ok(fields.every(f => f.required && f.type === 'checkbox')); return {}; },
    vps:(_route,{body}) => sent.push(body), notices });
  const run = code => vm.runInContext(code,ctx);
  for (const page of ['jobview','flow','board']) run(fs.readFileSync(require.resolve('../../local/public/' + page + '.js'),'utf8'));
  ctx.job = { id:'a', redlines:{ sha256:'ab'.repeat(32),rules:[grade],pre:['grade'],actual:['grade'],checks:{ noNewDeps:true } },
    redVerify:['second'], redResults:[{cmd:'second',code:1,out:'尾部<输出>'}], redChecks:['触犯红线「零依赖」：新增运行时依赖 abc'],
    risk:['触犯红线「评分规则」：改动评分'], status:'awaiting-impact',impact:{ text:'四节说明<正文>' } };
  let html = run("FL.detail.a = job; flDetailHtml('a')");
  for (const label of ['abababab','预命中：评分规则','实际命中：评分规则','没过','尾部&lt;输出','同意，开始改','打回重写','不做了','四节说明&lt;正文']) assert.ok(html.includes(label),label);
  html = run("Object.assign(job,{status:'awaiting',hardBlock:true,sha256:'x'}); flDetailHtml('a')");
  assert.match(html,/disabled>批准并合并/); assert.match(html,/红线硬挡/); assert.match(html,/badge bad/);
  run("BD.ticket = {id:'BD-1',version:7,doneChecks:['走查','看截图']}; bdWrite = (_t, work) => work(); bdError = text => notices.push(text)");
  const finish = () => ctx.ACTS['bd-move']({ dataset:{ status:'done' } });
  await finish(); assert.equal(sent.length,0); assert.match(notices[0],/没勾/);
  checked[1] = true; await finish(); assert.deepEqual(Array.from(sent[0].doneChecks),['走查','看截图']);
});
