'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { deferred } = require('./helpers/deferred.js');
const { fixture: vps } = require('./helpers/vps-run.js');
const { fixture, write } = require('./helpers/home-node.js');
const { gitRepo } = require('./helpers/git-fixture.js');
const { testWindow } = require('./fixtures/window.js');
const { runJob } = require('../../local/node-work.js');
const proto = require('../node-proto.js');
const flow = require('../flow.js');

async function until(fn) {
  const end = Date.now() + 15000;
  while (!fn() && Date.now() < end) await delay(10);
  assert.ok(fn(), '等待交棒状态变化超时');
}

// VPS 夹具运行 Linux 私有 Git 与进程组；执行机和 Windows 分支在下面独立注册。
const vpsPhases = process.platform === 'linux' ? ['running','verifying'] : [];
for (const phase of vpsPhases) test('VPS 在 ' + phase + ' 收手后接手者读到实际文件', async t => {
  const ready = deferred(), killed = deferred();
  let initial, signal;
  const block = async () => {
    const proc = a.list[0].proc;
    proc.kill = sig => { signal = sig; killed.resolve(); };
    ready.resolve(); await killed.promise;
  };
  const a = vps(t, 'handoff', {
    project: cwd => gitRepo(cwd, { text: 'before\n' }, { localAuthor:true }),
    async execute(wt, round) {
      if (round === 1) {
        write(wt, 'text', '半截改动\n');
        if (phase === 'running') await block();
      } else initial = fs.readFileSync(path.join(wt,'text'),'utf8');
    },
    async verify(wt, round) {
      if (round === 1 && phase === 'verifying') await block();
      return {code:0};
    },
  });
  const [created, old] = await a.post('jobs',{executor:'cursor',cwd:a.cwd,mode:'write',prompt:'原始需求',model:'manual',
    verify:'test-check',needs_approval:true,pre_review:false,retries:2});
  assert.equal(created,200,old.error); await ready.promise;
  const j = a.list[0];
  assert.equal(j.status,phase);
  const action = fields => a.post('action',{id:j.id,action:'handoff',...fields});
  assert.equal((await action({executor:'missing'}))[0],400);
  assert.match((await action({executor:'grok'}))[1].error,/还没装/);
  assert.equal((await action({executor:'opencode',model:'bad model'}))[0],400);
  assert.equal(signal,undefined);
  j.sid = 'old-session';
  const [code, next] = await action({executor:'opencode',model:'manual',note:'继续测试'});
  assert.equal(code,200,next.error);
  assert.equal(signal,'SIGTERM'); assert.equal(j.status,'cancelled'); assert.equal(j.handedTo,next.id);
  const n = a.list[1];
  assert.equal(n.handedFrom,j.id); assert.equal(n.executor,'opencode'); assert.equal(n.carry,j.id);
  assert.equal(j.rounds.length,1); assert.equal(j.rounds[0].final,true); assert.equal(j.rounds[0].verify,null);
  assert.match(n.prompt,/原始需求[\s\S]+交棒说明[\s\S]+前任的改动已经在工作区里/);
  assert.match(n.prompt,/继续测试/); assert.match(n.prompt,new RegExp(phase)); assert.notEqual(n.sid,'old-session');
  assert.match(j.msgs.at(-1).text,/交棒给/); assert.match(n.msgs[0].text,/接手自/);
  await until(() => a.recorded.has(n.id)); assert.equal(initial,'半截改动\n');
  assert.equal(fs.readFileSync(path.join(a.cwd,'text'),'utf8'),'before\n');
});

async function control(t, windows = false) {
  const a = fixture(t), name = 'worker', conf = path.join(a.temp,'control');
  const f = flow({HOME:a.temp, CONF_DIR:conf},{noTimers:true,offlineExecutors:true});
  t.after(() => f._t.saveNow());
  const call = (route,b,source='console') => f.handle('/flow/'+route,'POST',new URLSearchParams(),()=>b,source);
  const post = (route,b) => f.nodes.handle(name,'/node/'+route,b);
  const hello = handoff => post('hello',{v:1,node:name,version:'fixture',platform:windows?'win32':'linux',
    sandboxed:windows?'account':'bwrap',requiresApproval:false,concurrency:1,boardTurns:true,...(handoff && {handoff:true}),
    projects:[{id:'demo',label:'项目',path:a.root}],executors:[{id:'codex'},{id:'opencode'}]});
  const reg = await call('nodes',testWindow(conf)({id:name,name,action:'add'}));
  assert.equal(reg[0],200,reg[1].error); await hello(true);
  const create = async (fields={}) => {
    const [code,j] = await call('jobs',{node:name,project:'demo',executor:'codex',prompt:'原始需求',mode:'write',
      pre_review:false,needs_approval:true,...fields}); assert.equal(code,200,j.error);
    return f._t.jobs().find(k=>k.id===j.id);
  };
  const poll = (running=[]) => post('poll',{v:1,running});
  const action = (j,fields) => call('action',{id:j.id,action:'handoff',executor:'opencode',...fields});
  return {a,f,conf,post,hello,create,poll,action,call};
}

for (const windows of [false,true]) test((windows?'Windows 回环低权限':'Linux 执行机') + ' 轮询停机、交回补丁、接手开新会话',async t=>{
  const {a,create,poll,post,hello,action,f} = await control(t,windows);
  const grants = [];
  t.mock.method(require('../../local/win-box/job-home.js'),'prepare',()=>({vars:{HOME:a.temp},start:async()=>{},
    refresh:async()=>{},finish:async()=>{},sensitive:v=>v.toString().includes('private-fixture-value')}));
  if (windows) {
    const account = require('../../local/win-box/account.js');
    for (const k of ['grant','grantWork']) t.mock.method(account,k,async()=>grants.push(k));
  } else t.mock.method(require('../../local/linux-box.js'),'prepare',async()=>({kind:'bwrap'}));
  const j = await create(), [spec] = (await poll()).jobs, key = {id:j.id,attempt:spec.attempt};
  assert.equal((await action(j))[0],409);
  const started = deferred(), abort = new AbortController();
  const result = runJob({...a,spec,signal:abort.signal,host:{windows},accountMode:windows,bwrapMode:!windows,
    async execute({cwd,state,signal}) {
      state.out = {msgs:[windows?'前任回复 private-fixture-value':'已经写了半个文件'],text:[]};
      state.sid = 'old-session';
      write(cwd,'half.txt','节点半截改动'); started.resolve();
      await new Promise(resolve => signal.addEventListener('abort',resolve,{once:true}));
      signal.throwIfAborted();
    }});
  await started.promise;
  await post('events',{v:1,...key,items:[{kind:'status',status:'running',round:1,at:Date.now()}]});
  await hello(false);
  const [legacy,why] = await action(j); assert.equal(legacy,409); assert.match(why.error,/节点版本不支持中途交棒/);
  assert.deepEqual((await poll([key])).cancel,[]);
  await hello(true);
  assert.equal((await action(j,{executor:'cursor'}))[0],400); assert.deepEqual((await poll([key])).cancel,[]);
  const handed = action(j); await until(()=>j.stopReason);
  const [stop] = (await poll([key])).cancel; assert.deepEqual(proto.checkStop(stop),{...key,reason:'handoff'});
  abort.abort(stop.reason);
  const r = await result; proto.checkResult(r); assert.equal(r.handoff,true,r.error); assert.equal(r.status,'cancelled');
  assert.doesNotMatch(JSON.stringify(r),/private-fixture-value/);
  assert.equal(r.checkpoints.length,1); assert.match(Buffer.from(r.patch,'base64').toString(),/节点半截改动/);
  if (windows) assert.ok(grants.includes('grantWork'));
  await post('result',r); assert.equal((await post('result',r)).dup,true);
  const [code,n] = await handed; assert.equal(code,200,n.error);
  assert.equal(j.handedTo,n.id); assert.equal(n.handedFrom,j.id); assert.equal(j.status,'cancelled'); assert.equal(j.sha256,r.sha256);
  assert.equal(j.rounds[0].final,true); assert.equal(f._t.jobs().at(-1).carry,j.id);
  const [fresh] = (await poll()).jobs; assert.equal(fresh.executor,'opencode'); assert.equal(fresh.carry.patch,r.patch);
  assert.equal(fresh.board,undefined); assert.match(fresh.prompt,/交棒说明/); assert.doesNotMatch(fresh.prompt,/private-fixture-value/);
  assert.ok(fresh.prompt.includes(windows?'[已打码]':'已经写了半个文件'));
  const finished = await runJob({...a,spec:fresh,execute:async({cwd,state})=>{
    assert.equal(state.sid,undefined); assert.equal(fs.readFileSync(path.join(cwd,'half.txt'),'utf8'),'节点半截改动'); state.answer='已接手';
  }});
  assert.equal(finished.status,'ok',finished.error); await post('result',finished);
});

test('终态、回滚、指定轮次、摘要打码及长度上限',async t=>{
  const {a,f,conf,create,poll,post,action} = await control(t);
  const newWithResult = async (status,fields={}) => {
    const j = await create(fields), [spec] = (await poll()).jobs;
    let n=0;
    const r = await runJob({...a,spec:{...spec,verify:'node check.js',retries:1},execute:async({cwd,state})=>{
      state.answer='完整规划'+ '甲'.repeat(3300)+' 邮件 user@example.invalid 结尾'; write(cwd,'round.txt','第'+ ++n +'轮');
    },verifyRun:async()=>({code:Number(n===1),stdout:Buffer.from(Array.from({length:55},(_,i)=>'行'+i+' user@example.invalid').join('\n')),stderr:Buffer.alloc(0)})});
    assert.equal(r.status,'ok',r.error);
    await post('result',{...r,status,...(status==='failed' && {error:'中途错误'})}); return {j,r};
  };
  const {j,r} = await newWithResult('ok');
  assert.equal(j.status,'awaiting');
  const missing = await action(j,{fromRound:9}); assert.equal(missing[0],404); assert.equal(j.status,'awaiting');
  assert.equal((await action(j,{model:'bad model'}))[0],400); assert.equal(j.status,'awaiting'); assert.equal(j.handedTo,undefined);
  const platform = require('../platform/index.js'), rename = platform.rename;
  const fault = t.mock.method(platform,'rename',(src,dest)=>{
    if (dest === path.join(conf,'flow/jobs.json')) throw Error('模拟持久化失败');
    return rename(src,dest);
  });
  const failed = await action(j,{fromRound:1});
  fault.mock.restore();
  assert.match(failed[1].error,/写入失败/); assert.equal(j.status,'awaiting');
  assert.equal(j.handedTo,undefined); assert.equal(f._t.jobs().length,1);
  const [code,n] = await action(j,{fromRound:1,note:'检查文件'});
  assert.equal(code,200,n.error); assert.equal(j.status,'rejected'); assert.equal(j.handedTo,n.id);
  const [selected] = (await poll()).jobs; assert.equal(selected.carry.patch,r.checkpoints[0].patch); assert.match(selected.prompt,/第 1 轮/);
  assert.doesNotMatch(selected.prompt,/user@example.invalid|行40\b|完整规划/); assert.match(selected.prompt,/行39/);
  assert.match(selected.prompt,/已打码/); assert.ok(j.struggled);
  assert.equal((await action(j))[0],409);
  const ok = {v:1,id:n.id,attempt:1,status:'ok',answer:'好',rounds:1,files:[],verifies:[]};
  await post('result',ok);
  for (const terminal of ['failed','rejected','cancelled']) {
    const {j:old} = await newWithResult('failed');
    old.status=terminal;
    const [status,next] = await action(old); assert.equal(status,200,next.error);
    const [s] = (await poll()).jobs;
    assert.equal(s.carry.sha256,old.sha256);
    await post('result',{...ok,id:next.id});
  }
  const {j:cleaned} = await newWithResult('failed');
  fs.unlinkSync(path.join(conf,'flow',cleaned.id+'.patch'));
  const [cleanCode,noPatch] = await action(cleaned); assert.equal(cleanCode,200,noPatch.error);
  const [noCarry] = (await poll()).jobs; assert.equal(noCarry.carry,undefined); assert.match(noCarry.prompt,/补丁已清理/);
  await post('result',{...ok,id:noPatch.id});
  const plan = await create({mode:'read'}); await poll();
  const answer = '规划开头'+'甲'.repeat(3600)+' user@example.invalid 规划结尾';
  await post('result',{...ok,id:plan.id,answer}); assert.equal(plan.status,'done');
  assert.equal((await action(plan))[0],400);
  const [,kid] = await action(plan,{mode:'write'}); const [s] = (await poll()).jobs;
  assert.equal(s.id,kid.id); assert.equal(s.carry,undefined); assert.match(s.prompt,/下面是规划，请按规划实现/);
  assert.ok(s.prompt.includes('规划开头'+'甲'.repeat(3600))); assert.doesNotMatch(s.prompt,/user@example.invalid/);
  await post('result',{...ok,id:kid.id});
  const [chainCode,chain] = await action(f._t.jobs().find(k=>k.id===kid.id),{model:'another-model'});
  assert.equal(chainCode,200,chain.error);
  const [continued]=(await poll()).jobs;
  assert.equal(continued.executor,'opencode'); assert.equal(continued.model,'another-model'); assert.equal(continued.board,undefined);
  assert.equal(continued.prompt.split('【交棒说明】').length,2); assert.match(continued.prompt,/原始需求/);
  await post('result',{...ok,id:chain.id});
  const pending=await create(); await poll();
  await post('events',{v:1,id:pending.id,attempt:1,items:[{kind:'status',status:'settling',at:Date.now()}]});
  assert.equal((await action(pending))[0],409); assert.deepEqual((await poll([{id:pending.id,attempt:1}])).cancel,[]);
  assert.throws(()=>proto.checkStop({id:'fixture',attempt:1,reason:'other'}));
  assert.throws(()=>proto.checkResult({...ok,handoff:true}));
  f._t.saveNow(); const stored=JSON.parse(fs.readFileSync(path.join(conf,'flow/jobs.json')));
  assert.doesNotMatch(JSON.stringify(stored.filter(k=>k.handedFrom)),/user@example.invalid/);
});

test('MCP control 传递接手参数到真实派单入口',async t=>{
  const h = await control(t), j = await h.create({mode:'read'});
  await h.poll();
  await h.post('result',{v:1,id:j.id,attempt:1,status:'ok',answer:'实施规划',rounds:1,files:[],verifies:[]});
  const filename = require.resolve('../flow-mcp.js');
  const mcpModule = { exports: {} };
  fs.writeFileSync(path.join(h.conf, 'flow-mcp.token'), 'fixture', { mode: 0o600 });
  // 桥在加载时确定令牌目录，使用测试控制面的配置，避免读取宿主账号。
  require('node:vm').compileFunction(fs.readFileSync(filename, 'utf8'), ['require', 'module', 'process'], { filename })(
    require('node:module').createRequire(filename), mcpModule, { argv: [], env: { VPSC_CONF_DIR: h.conf } });
  const mcp = mcpModule.exports;
  const schema = mcp.TOOLS.find(row=>row.name==='control').inputSchema.properties;
  assert.ok(schema.action.enum.includes('handoff'));
  for (const k of ['executor','model','effort','account','mode','fromRound','note']) assert.ok(schema[k]);
  const {EventEmitter} = require('node:events');
  let body;
  t.mock.method(require('node:http'),'request',(opts,response)=>{
    assert.equal(opts.path,'/flow/action');
    assert.equal(opts.headers['x-vpsc-token'], 'fixture');
    const req = new EventEmitter();
    req.write = s=>{body=JSON.parse(s);};
    req.end = async()=>{
      const [code,result] = await h.call('action',body,'mcp');
      const res = new EventEmitter(); res.statusCode=code; response(res);
      res.emit('data',JSON.stringify(result)); res.emit('end');
    };
    return req;
  });
  const args = {action:'handoff',id:j.id,mode:'write',executor:'opencode',account:'auto',effort:'high',model:'manual',note:'执行计划'};
  const text = await mcp.call('req','control',args);
  for (const [k,v] of Object.entries(args)) assert.equal(body[k],v);
  assert.ok(text.includes(j.handedTo));
  const [fresh] = (await h.poll()).jobs;
  assert.equal(fresh.model,'manual'); assert.equal(fresh.effort,'high'); assert.match(fresh.prompt,/执行计划/);
});

test('流程在收手时等快照，待批版本换人后重新走原步骤',async t=>{
  const {dir} = fixture(t), rf = path.join(dir,'runs.json');
  const runs = ['live','approved-later'].map((id,i)=>({
    id,status:i?'waiting':'running',name:'流程',steps:[{type:'job'},{type:'confirm'}],
    i:i?2:0,cur:i?null:'old0',pending:i?'old1':null,wait:i?{kind:'approve',job:'old1'}:null,
    jobs:[{id:'old'+i,kind:'job',step:0}],log:'',
  }));
  fs.writeFileSync(rf,JSON.stringify(runs));
  const old = {id:'old0',stopReason:'handoff',status:'cancelled'};
  const jobs = [old,{id:'old1',handedTo:'new1',status:'rejected'},
    {id:'new0',status:'running'},{id:'new1',status:'running'}];
  const p = require('../flow-pipe.js')({DIR:dir,find:id=>jobs.find(j=>j.id===id),TERMINAL:new Set(['cancelled','rejected','done']),event(){}});
  await p._tick(); let state = JSON.parse(fs.readFileSync(rf));
  assert.equal(state[0].status,'running'); assert.equal(state[0].cur,'old0');
  assert.equal(state[1].cur,'new1'); assert.equal(state[1].i,0); assert.equal(state[1].wait,null);
  old.handedTo='new0'; delete old.stopReason; await p._tick();
  state=JSON.parse(fs.readFileSync(rf)); assert.equal(state[0].cur,'new0');
  jobs[2].status='done'; await p._tick();
  assert.equal(JSON.parse(fs.readFileSync(rf))[0].wait.kind,'confirm');
});

test('真实节点代理声明能力并把停止原因传到本轮执行信号',async t=>{
  const a=fixture(t);
  // 模拟已配置的 Linux 节点。宿主可以是 Windows，接单不依赖宿主当前的空闲内存。
  require('../platform/index.js').privateWrite(path.join(a.dir, 'node.json'),
    JSON.stringify({ ...a.config, isolation: 'bwrap', autoResources: false }));
  const started=deferred(), complete=deferred();
  const key={id:a.spec.id,attempt:1};
  let hello, polls=0;
  const worker = require('../../local/node-agent.js').agent({dir:a.dir,owner:a.temp,hostPlatform:'linux',
    inspect:()=>({codex:{installed:true,loggedIn:true}}),inspectBox:async()=>({ok:true}),disk:async()=>undefined,
    selfCheck:()=>[],gatewayService:{ensure(){},stop(){},status:()=>({state:'unconfigured'})},
    runJob:async({signal})=>{
      started.resolve();
      await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
      assert.equal(signal.reason,'handoff');
      return {v:1,...key,status:'cancelled',handoff:true,answer:'已停',rounds:1,verifies:[],files:[]};
    },
    post:async(route,body)=>{
      if (route==='hello') {hello=body;return {leaseMs:90000};}
      if (route==='poll') return ++polls===1?{jobs:[a.spec],cancel:[],apply:[]}:{jobs:[],apply:[],cancel:[{...key,reason:'handoff'}]};
      if (route==='result') complete.resolve(body);
      return {ok:true};
    }});
  t.after(()=>worker.stop());
  await worker.step(); await started.promise; assert.equal(hello.handoff,true);
  await worker.step(); const r=await complete.promise; assert.equal(r.status,'cancelled'); assert.equal(r.handoff,true);
});

test('交棒停止与节点结算事件交错，仍交回完整快照',async t=>{
  const a = fixture(t), ctrl = new AbortController();
  const r = await runJob({...a,spec:{...a.spec,verify:''},signal:ctrl.signal,
    execute:async({cwd,state})=>{write(cwd,'last.txt','最后的改动');state.answer='已完成';},
    emit:item=>{if (item.status==='settling') ctrl.abort('handoff');},
  });
  assert.equal(r.status,'cancelled',r.error); assert.equal(r.handoff,true);
  assert.match(Buffer.from(r.patch,'base64').toString(),/最后的改动/); assert.equal(r.checkpoints[0].final,true);
});

test('收手的最终补丁命中当单凭据，控制面拒绝续派',async t=>{
  const {a,f,create,poll,post,action} = await control(t);
  const j=await create(), [spec]=(await poll()).jobs, key={id:j.id,attempt:1};
  const abort=new AbortController(), started=deferred(), secret='private-handoff-fixture';
  const execution=runJob({...a,spec,signal:abort.signal,privateText:text=>text.includes(secret),
    execute:async({cwd,signal})=>{
      write(cwd,'half',secret); started.resolve();
      await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
      signal.throwIfAborted();
    }});
  await started.promise;
  await post('events',{v:1,...key,items:[{kind:'status',status:'running',at:Date.now(),round:1}]});
  const handoff=action(j); await until(()=>j.stopReason);
  abort.abort((await poll([key])).cancel[0].reason);
  const r=await execution;
  assert.equal(r.patch,undefined); assert.equal(r.checkpoints,undefined); assert.ok(!JSON.stringify(r).includes(secret));
  await post('result',r);
  const [code,error]=await handoff;
  assert.equal(code,400); assert.match(error.error,/凭据/); assert.equal(j.handedTo,undefined); assert.equal(f._t.jobs().length,1);
});

test('applied 交棒直接在合入后的目录继续，不重放旧补丁',async t=>{
  const {a,conf,call,create,poll,post,action} = await control(t);
  const j = await create(), [spec] = (await poll()).jobs;
  const r = await runJob({...a,spec,execute:async({cwd,state})=>{
    write(cwd,'change','合入版本'); state.answer='已提交版本';
  }});
  const apply = require('../../local/node-apply.js');
  apply.remember(a.dir,spec,a.project,r);
  await post('result',r); assert.equal(j.status,'awaiting');
  const [code,body] = await call('action',testWindow(conf)({id:j.id,action:'approve',sha256:j.sha256,commit:'保存改动'}));
  assert.equal(code,200,body.error);
  const [specApply] = (await poll()).apply;
  const merged = await apply.applyJob(a.dir,specApply,a.config); assert.ok(merged.ok,merged.error);
  await post('applied',merged); assert.equal(j.status,'applied');
  const [nextCode,next] = await action(j); assert.equal(nextCode,200,next.error);
  const [fresh] = (await poll()).jobs; assert.equal(fresh.carry,undefined); assert.equal(fresh.id,next.id);
  const done = await runJob({...a,spec:fresh,execute:async({cwd,state})=>{
    assert.equal(fs.readFileSync(path.join(cwd,'change'),'utf8'),'合入版本'); state.answer='确认合入版本';
  }});
  assert.equal(done.status,'ok',done.error); await post('result',done);
});
