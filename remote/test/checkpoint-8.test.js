'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { fixture, write } = require('./helpers/home-node.js');
const { fixture: vps } = require('./helpers/vps-run.js');
const { gitRepo } = require('./helpers/git-fixture.js');
const { testWindow } = require('./fixtures/window.js');
const flow = require('../flow.js');
const view = require('../flow-view.js');
const proto = require('../node-proto.js');
const { runJob, git } = require('../../local/node-work.js');
const { systemClock } = require('../node-protection.js');
const { remember, applyJob, revertJob, pruneJobs } = require('../../local/node-apply.js');
const hash = b => crypto.createHash('sha256').update(b).digest('hex');
const bytes = b => Buffer.from(b, 'base64');
const query = (f, route, params) => f.handle('/flow/' + route, 'GET', new URLSearchParams(params), null, 'console');
const gitAt = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore','pipe','pipe'] }).trim();
async function until(fn) {
  const end = Date.now() + 12000;
  while (!fn() && Date.now() < end) await delay(10);
  assert.ok(fn(), '等待状态变化超时');
}

if (process.platform === 'linux') {
  test('VPS 两轮独立索引、执行计时、切换后返工、显式提交与撤销引用', async t => {
    const inputs = [], verification = [];
    let executorMs = 0, before;
    const a = vps(t, 'retry', {
      project: cwd => gitRepo(cwd, { text: 'before\n' }, { localAuthor: true }),
      async execute(wt, n) {
        const started = Date.now();
        const meta = path.join(path.dirname(wt), 'base.git');
        if (n === 1) before = fs.readFileSync(path.join(meta, 'index'));
        inputs.push(fs.readFileSync(path.join(wt, 'text'), 'utf8'));
        write(wt, 'text', 'version ' + n + '\n');
        write(wt, 'node_modules/example/x', 'excluded');
        await delay(35); // guard:ok 测 flow.js 真实 Date.now() 计 execMs 只算执行不算验收，无假时钟注入点
        executorMs += Date.now() - started;
      },
      async verify(wt, n) {
        if (n && a.list[0].wt === wt) {
          const j = a.list[0], args = ['--git-dir=' + j.baseGit];
          verification.push({
            index: fs.readFileSync(path.join(j.baseGit, 'index')), head: gitAt(wt, [...args, 'rev-parse','HEAD']),
            parent: gitAt(wt, [...args, 'rev-parse', 'refs/vpsc/rounds/' + n + '^']),
            previous: n === 1 ? j.base : gitAt(wt, [...args, 'rev-parse','refs/vpsc/rounds/1']),
          });
        }
        await delay(130); // guard:ok 拉开验收耗时与执行耗时差距以验证 execMs 排除验收，flow.js 无假时钟注入点
        return { code: Number(n === 1), out: n === 1 ? 'first check failed' : '' };
      },
    });
    const index = fs.readFileSync(path.join(a.cwd, '.git', 'index'));
    const [code, j] = await a.post('jobs', { executor: 'cursor', cwd: a.cwd, prompt: '测试', model: 'manual', mode: 'write',
      verify: 'fixture-check', save_verify: true, needs_approval: true, retries: 1 });
    assert.equal(code, 200, j.error); await a.finished;
    const job = a.list[0], [r1, r2] = job.rounds;
    assert.equal(job.status, 'awaiting', job.log);
    assert.equal(r1.verify.code, 1); assert.equal(r2.verify.code, 0); assert.equal(r2.final, true);
    assert.ok(job.ranAt <= job.settledAt);
    assert.ok(Math.abs(job.execMs - executorMs) < 110, JSON.stringify([job.execMs, executorMs]));
    for (const v of verification) { assert.deepEqual(v.index, before); assert.equal(v.head, job.base); assert.equal(v.parent, v.previous); }
    assert.equal(verification.length, 2);
    assert.deepEqual(fs.readFileSync(path.join(a.cwd, '.git', 'index')), index);
    for (const r of job.rounds) assert.deepEqual(r.files.map(f => f.path), ['text']);
    const get = (scope, n) => query(a.f, 'view', { id: j.id, scope, n });
    const action = (act, more) => a.post('action', { action: act, id: j.id, ...more });
    assert.equal((await get('upto',77))[0],404);
    assert.equal((await get('round',1))[1].sha256,r1.sha256);
    assert.match((await get('round',2))[1].patch, /-version 1/);
    assert.match((await get('upto',2))[1].patch, /-before/);
    const patchDir = path.join(a.conf,'flow');
    assert.equal(fs.existsSync(path.join(patchDir,j.id + '.r2.patch')),false);
    assert.equal((await action('use-round',{n:1}))[0],200);
    assert.match(job.risk.join(' '),/第 1 轮.*之后 1 轮已撤掉/);
    assert.equal((await get('job',1))[1].sha256,r1.sha256);
    assert.equal((await action('approve',{sha256:r1.sha256}))[0],403);
    assert.equal((await action('rework',{notes:[{sha256:r2.sha256,text:'旧批注'}]}))[0],409);
    assert.equal((await action('use-round',{n:2}))[0],200);
    assert.equal(job.usedRound,undefined); assert.equal(job.sha256,r2.sha256); assert.equal(job.verifyResult.code,0);
    const sign = testWindow(a.conf);
    const approved = await a.post('action', sign({id:j.id,action:'approve',sha256:r2.sha256,commit:'批准测试版本'}));
    assert.equal(approved[1].status,'applied',JSON.stringify(approved));
    const ref = 'refs/vpsc/jobs/' + j.id;
    assert.equal(gitAt(a.cwd,['rev-parse',ref]),job.commit);
    assert.equal(gitAt(a.cwd,['rev-list','--count','HEAD']),'2');
    assert.equal((await action('use-round',{n:1}))[0],409);
    const [status, next] = await action('rework',{fromRound:1});
    assert.equal(status,200,next.error);
    assert.match(a.list[1].prompt,/代码已回到第 1 轮.*第 2–2 轮的改动已撤掉/);
    assert.match(a.list[1].prompt,/第 2 轮：[\s\S]*完成/);
    await until(() => a.recorded.has(next.id));
    assert.equal(inputs[2],'version 1\n');
    assert.equal((await action('revert'))[0],200);
    assert.equal(gitAt(a.cwd,['rev-parse',ref + '-undo']),job.revertCommit);
    gitAt(a.cwd,['update-ref','refs/vpsc/jobs/missing',job.commit]);
    gitAt(a.cwd,['update-ref','refs/vpsc/other',job.commit]);
    gitAt(a.cwd,['branch','external',job.commit]);
    await a.f._t.sweepWorktrees();
    assert.equal(gitAt(a.cwd,['for-each-ref','refs/vpsc/jobs/missing']),'');
    assert.equal(gitAt(a.cwd,['rev-parse',ref]),job.commit);
    job.endedAt = Date.now()-31*864e5;
    await a.f._t.sweepWorktrees();
    assert.equal(gitAt(a.cwd,['for-each-ref',ref]),'');
    assert.equal(gitAt(a.cwd,['rev-parse','refs/vpsc/other']),job.commit);
    assert.equal(gitAt(a.cwd,['rev-parse','external']),job.commit);
    assert.equal((await action('delete'))[0],200);
    assert.equal(fs.existsSync(path.join(patchDir,j.id+'.r1.delta.patch')), false);
  });
  for (const cancel of [false,true]) test('VPS 结算时释放账号与网关，' + (cancel ? '结算中取消' : '执行失败'), async t => {
    let releases = 0, resume, entered;
    const started = new Promise(r => { entered = r; }), gate = new Promise(r => { resume = r; });
    const gateway = require('../flow-gateway.js');
    const a = vps(t, cancel ? 'write' : 'partial', { execute: () => { a.list[0].gatewayLease = 'fixture'; },
      modules: { './flow-gateway.js': { ...gateway, flowGateway: options => ({
        ...gateway.flowGateway(options), async finish(j) { releases++; delete j.gatewayLease; entered(); await gate; },
      }) } } });
    const calls = t.mock.method(a.f.accounts,'releaseExecution');
    const [status, j] = await a.post('jobs',{executor:'cursor',cwd:a.cwd,prompt:'测试',model:'manual',mode:'write'});
    assert.equal(status,200,j.error); await started;
    assert.equal(a.list[0].status,'settling');
    assert.equal(a.f.accountInUse('cursor','default'),'');
    const stop = cancel && a.post('action',{id:j.id,action:'cancel'});
    resume(); if (stop) await stop;
    await a.finished;
    assert.equal(releases,1); assert.equal(calls.mock.callCount(),1);
    assert.equal(a.list[0].status,cancel ? 'cancelled' : 'failed');
    assert.ok(a.list[0].settledAt >= a.list[0].ranAt);
  });
}

async function nodeRounds(t, windows, secret) {
  const a = fixture(t), times = [], snapshots = [], metaIndex = [];
  const module = (p) => require('../../local/' + p);
  const grants = [];
  const policy = JSON.stringify({ version: 1, checks: { noNewDeps: true, commitZh: true } });
  write(a.root, '.vpsc/redlines.json', policy);
  write(a.root, 'only-first.txt', 'base');
  a.git('add', 'only-first.txt', '.vpsc/redlines.json');
  a.git('commit', '-qm', '新增受测基线');
  t.mock.method(module('win-box/job-home.js'), 'prepare', () => ({ vars:{ HOME:a.temp },
    start:async()=>{}, finish:async()=>{}, refresh:async()=>{}, sensitive:b => secret && b.toString().includes(secret) }));
  if (windows) {
    t.mock.method(module('win-box/account.js'), 'grant', async () => grants.push('home'));
    t.mock.method(module('win-box/account.js'), 'grantWork', async () => grants.push('work'));
  } else t.mock.method(module('linux-box.js'), 'prepare', async () => ({ kind:'bwrap' }));
  let n = 0;
  let fakeNow = Date.now();
  const clock = { ...systemClock, now: () => fakeNow };
  const r = await runJob({ ...a, spec: { ...a.spec, id: windows ? 'win' : 'worker', redSha256: hash(policy), redVerify: [] }, bwrapMode:!windows, accountMode:windows, clock,
    host:{windows}, emit: e => times.push(e), execute:async ({cwd,state}) => {
      n++; if (n === 1) metaIndex.push(fs.readFileSync(cwd + '.gitmeta/index'));
      write(cwd, 'output.txt', n === 1 ? (secret || 'first') : 'last');
      write(cwd, 'only-first.txt', n === 1 ? 'first' : 'base');
      if (n === 1) write(cwd, 'package.json', '{"dependencies":{"fixture":"1"}}');
      else fs.unlinkSync(path.join(cwd, 'package.json'));
      write(cwd, 'node_modules/foo/bar','excluded');
      state.answer = (n === 1 ? '提交信息：English\n' : '') + '回复 ' + n + ' ' + 'x'.repeat(1550) + ' ' + 'test' + '@example.invalid';
      const started = clock.now(); fakeNow += 35; snapshots.push(clock.now() - started);
    }, verifyRun:async (_cmd,_args,{cwd}) => {
      if (n) metaIndex.push(fs.readFileSync(cwd + '.gitmeta/index'));
      fakeNow += 110; return {code:Number(n === 1),stdout:Buffer.from(Array.from({length:100}, (_,i) => i + ' 验收摘要 ' + 'x'.repeat(80)).join('\n')),stderr:Buffer.alloc(0)};
    } });
  assert.equal(r.status,'ok',r.error); proto.checkResult(r);
  assert.ok(Math.abs(r.execMs - snapshots.reduce((a,b) => a+b,0)) < 90);
  assert.equal(times.filter(e => e.status === 'settling').length,1);
  for (const idx of metaIndex) assert.deepEqual(idx,metaIndex[0]);
  if (windows) assert.deepEqual(grants,['home','work','work']);
  return { a, r };
}
for (const windows of [false,true]) test((windows ? 'Windows 低权限回环' : 'Linux 执行机') + ' 两轮、计时、选中首轮后合入撤销与清理', async t => {
  const {a,r} = await nodeRounds(t,windows);
  const [first,last] = r.checkpoints;
  assert.equal(first.verify.code,1); assert.equal(last.verify.code,0); assert.equal(last.final,true); assert.equal(last.patch,undefined);
  assert.equal(first.sha256, hash(bytes(first.patch))); assert.equal(first.delta,first.patch);
  assert.ok(first.files.every(f => !f.path.startsWith('node_modules')));
  assert.equal(first.verifyOut.split('\n').length,20);
  assert.match(first.verifyOut,/^0 验收摘要/);
  assert.deepEqual(first.redChecks,['触犯红线「零依赖」：新增运行时依赖 fixture','红线：提交信息要中文动词开头']);
  assert.deepEqual(last.redChecks,[]); assert.ok(last.answer.length<=1500);
  assert.ok(!last.answer.includes('@example.invalid'));
  assert.equal(last.sha256,r.sha256); assert.match(bytes(last.delta).toString(), /-first/);
  remember(a.dir,r,a.project,r);
  const name = 'only-first.txt';
  const preview = await require('../../local/node-agent.js').fileCheck(a.dir, a.config, {
    job:r.id, attempt:1, project:a.project.id, projectPath:a.root, path:name, source:'patch',
    entry:first.files.find(f => f.path === name), hash:first.sha256, patch:first.patch
  }, new Map(), () => false);
  assert.equal(preview.file?.text,'first',JSON.stringify(preview));
  const spec = {v:1,id:r.id,attempt:1,sha256:first.sha256,patch:first.patch,project:a.project.id,commitMsg:'选用首轮'};
  const applied = await applyJob(a.dir,spec,a.config); assert.ok(applied.ok,applied.error);
  const ref = 'refs/vpsc/jobs/' + r.id;
  assert.equal(a.git('rev-parse',ref),applied.commit); assert.equal(a.git('rev-list','--count','HEAD'),'3');
  assert.equal(fs.readFileSync(path.join(a.root,'output.txt'),'utf8'),'first');
  const undo = await revertJob(a.dir,{id:'undo',job:r.id,project:a.project.id,attempt:1,sha256:first.sha256,commit:applied.commit,msg:'撤回首轮'},a.config);
  assert.ok(undo.ok,undo.error); assert.equal(a.git('rev-parse',ref+'-undo'),undo.commit);
  const messages = [];
  await view.pinCommit(args => git(a.root,args),r.id,undo.commit,s => messages.push(s));
  assert.equal(a.git('rev-parse',ref),applied.commit); assert.equal(messages.length,1);
  a.git('update-ref','refs/vpsc/other',applied.commit); a.git('branch','external',applied.commit);
  a.git('update-ref',ref+'-undo-0123456789ab',undo.commit); // ② 按文件撤销的引用也算本单的
  await pruneJobs(a.dir,a.config,[r.id]); assert.equal(a.git('rev-parse',ref+'-undo'),undo.commit);
  assert.equal(a.git('rev-parse',ref+'-undo-0123456789ab'),undo.commit);
  await pruneJobs(a.dir,a.config,[]); assert.equal(a.git('for-each-ref','refs/vpsc/jobs/'),'');
  assert.equal(a.git('rev-parse','refs/vpsc/other'),applied.commit); assert.equal(a.git('rev-parse','external'),applied.commit);
});
test('早一轮含凭据，只交安全的最终版，补丁与元数据都不带原文', async t => {
  const secret = 'opaque-round-credential';
  const {r} = await nodeRounds(t,false,secret);
  assert.equal(r.checkpoints[0].dropped,view.secretRound); assert.equal(r.checkpoints[0].patch,undefined);
  assert.equal(r.checkpoints[1].deltaDropped,view.secretRound);
  assert.ok(r.checkpoints[1].final); assert.ok(!bytes(r.patch).includes(secret));
  assert.ok(!JSON.stringify(r).includes(secret));
});
test('检查点合计 20 MiB，超限淘汰最早的补丁且可切回最终版', () => {
  const payload = Buffer.alloc(7 << 20).toString('base64');
  const rows = view.boundRounds([{n:1,patch:payload,delta:payload},{n:2,final:true,delta:payload}]);
  assert.equal(rows[0].dropped,'太大'); assert.equal(rows[0].patch,undefined);
  assert.equal(rows[1].delta,payload);
});

test('节点回执经控制面结算、验指纹、离线读轮次、返工带对应补丁，旧节点兼容', async t => {
  const {a,r} = await nodeRounds(t,false);
  const conf = path.join(a.temp,'control'), name = 'worker';
  const f = flow({HOME:a.temp, CONF_DIR:conf},{offlineExecutors:true,noTimers:true});
  t.after(() => f._t.saveNow());
  const call = (route, b) => f.handle('/flow/'+route,'POST',new URLSearchParams(),()=>b,'console');
  const post = (route, b) => f.nodes.handle(name,'/node/'+route,b);
  const sign = testWindow(conf);
  const [registered, registration] = await call('nodes',sign({id:name,name,action:'add'}));
  assert.equal(registered,200,registration.error);
  await post('hello',{v:1,node:name,version:'fixture',platform:'linux',concurrency:1,requiresApproval:false,sandboxed:'bwrap',
    boardTurns:true,projects:[{id:'demo',label:'项目',path:a.root}],executors:[{id:'codex'}]});
  const create = async () => {
    const [status, body] = await call('jobs',{node:name,project:'demo',executor:'codex',prompt:'节点测试',mode:'write',
      needs_approval:true,pre_review:false});
    assert.equal(status,200,body.error); return body.id;
  };
  const poll = (running = [], fields) => post('poll',{v:1,running,...fields});
  const id = await create(), [spec] = (await poll()).jobs, key = {id,attempt:spec.attempt};
  const job = f._t.jobs().find(j => j.id===id);
  job.startedAt = Date.now() - r.execMs - 1000;
  const event = {v:1,...key,items:[{kind:'status',status:'settling',at:Date.now(),ranAt:r.ranAt,execMs:r.execMs}]};
  await post('events',event); await post('events',event);
  const second = await create();
  assert.equal((await poll([key])).jobs[0].id,second,'结算期间并发 1 仍可再领单');
  assert.equal((await query(f,'file',{id,path:'output.txt'}))[0],409);
  const result = {...r,...key};
  assert.throws(() => proto.checkResult(result,r.execMs-1),/execMs/);
  for (const [k,v] of [['execMs',-1],['ranAt',0.1]]) assert.throws(()=>proto.checkResult({...result,[k]:v}));
  await post('result',result);
  assert.equal((await post('result',result)).dup,true);
  assert.equal(job.status,'awaiting',job.log); assert.equal(job.execMs,r.execMs); assert.ok(job.settledAt>=r.ranAt);
  const [first,last] = job.rounds;
  assert.ok(!JSON.stringify(job.rounds).includes(r.checkpoints[0].patch));
  assert.equal((await query(f,'view',{id,scope:'upto',n:1}))[1].sha256,first.sha256);
  const action = (action, fields) => call('action',{id,action,...fields});
  assert.equal((await action('use-round',{n:1}))[0],200);
  assert.equal((await query(f,'view',{id,scope:'job'}))[1].sha256,first.sha256);
  assert.match(job.risk.join(' '),/之后 1 轮已撤掉/);
  assert.equal((await action('use-round',{n:2}))[0],200);
  assert.equal(job.sha256,last.sha256);
  const old = {v:1,id:second,attempt:1,status:'ok',rounds:1,answer:'完成',files:[],verifies:[]};
  await post('result',old);
  const oldJob = f._t.jobs().find(j=>j.id===second);
  assert.equal(oldJob.rounds,undefined); assert.equal(oldJob.execMs,undefined); assert.equal(oldJob.status,'done');
  const [code,kid] = await action('rework',{fromRound:1});
  assert.equal(code,200,kid.error); const [next] = (await poll()).jobs;
  assert.equal(next.id,kid.id); assert.equal(next.carry.patch,r.checkpoints[0].patch);
  assert.equal(next.carry.sha256,first.sha256); assert.equal(next.board,undefined);
  assert.match(next.prompt,/第 2 轮/); assert.ok(!next.prompt.includes('@example.invalid'));
  // 这个控制面夹具没有登记红线，接单前恢复其真实项目配置。
  fs.unlinkSync(path.join(a.root, '.vpsc/redlines.json'));
  let initial;
  const resumed = await runJob({...a,spec:next,execute:async ({cwd,state}) => {
    initial = fs.readFileSync(path.join(cwd,'output.txt'),'utf8'); assert.equal(state.sid,undefined); state.answer='接手';
  }});
  assert.equal(resumed.status,'ok',resumed.error); assert.equal(initial,'first');
  await post('result',{...old,id:next.id});
  const third = await create(); await poll();
  const thirdJob = f._t.jobs().find(j => j.id===third);
  thirdJob.startedAt = Date.now()-1000-r.execMs;
  const corrupt = {...r,id:third,checkpoints:[{...r.checkpoints[0],deltaSha256:'a'.repeat(64)},r.checkpoints[1]]};
  await post('result',corrupt);
  assert.equal(thirdJob.rounds[0].dropped,'sha256 不符'); assert.match(thirdJob.log,/sha256 不符/);
  assert.equal(thirdJob.sha256,last.sha256);
  const [missing,why] = await query(f,'view',{id:third,scope:'upto',n:1});
  assert.equal(missing,404); assert.equal(why.dropped,'sha256 不符');
  oldJob.endedAt = Date.now()-31*864e5;
  const retained = (await poll([],{pruneRefs:true})).retainedJobs;
  assert.ok(retained.includes(third)); assert.ok(!retained.includes(second));
  const fourth = await create(); await poll();
  await post('events',{...event,id:fourth});
  await call('action',{id:fourth,action:'cancel'});
  assert.ok((await poll([{id:fourth,attempt:1}])).cancel.some(j=>j.id===fourth));
  await post('result',{...old,id:fourth,status:'cancelled'});
  assert.equal(f._t.jobs().find(j=>j.id===fourth).status,'cancelled');
});

test('对比窗口的 execSecs 只用两边都有执行计时的同类记录', () => {
  const ledger = require('../flow-ledger.js'), start = Date.now();
  const row = (after, execSecs) => ({ cls:'write', accepted:{ at:start+(after ? 1 : -1), opt:after ? ['rules'] : [],
    quota:{five:1},reworks:0,redos:0,secs:8,...(execSecs===undefined ? {} : {execSecs}) } });
  const metrics = ledger.evaluate([row(false,4),row(false),row(true),row(true,2)],start,'rules').metrics;
  assert.deepEqual(metrics.execSecs,{before:4,after:2,improvement:50});
  assert.deepEqual(metrics.secs,{before:8,after:8,improvement:0});
});

test('控制面切换期间会识别 VPS 结算中的任务', () => {
  const { checkJobs } = require('../../tools/deploy.js');
  const read = node => ({status:0,stdout:JSON.stringify([{id:'fixture',title:'结算',status:'settling',node}])});
  assert.equal(checkJobs(read('vps')).ok,false);
  assert.equal(checkJobs(read('worker')).ok,true);
});
