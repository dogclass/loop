'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const http = require('http');
const flow = require('../flow.js');
const proto = require('../node-proto.js');
const { windowSigner } = require('../../local/window-sign.js');
const { agent, transport } = require('../../local/node-agent.js');
const { fixture } = require('./helpers/home-node.js');
const { connect } = require('./fixtures/http-wire.js');
const { testWindow } = require('./fixtures/window.js');
const { controller } = require('../../local/node-console.js');
const { waitFor } = require('./helpers/wait-for.js');
const pause = ms => new Promise(r => setTimeout(r,ms));
async function setup(t) {
  const a = fixture(t), home = path.join(a.temp,'control'), conf = path.join(home,'.config/vpsc');
  const f = flow({ HOME:home,CONF_DIR:conf },{noTimers:true,offlineExecutors:true});
  const signer = windowSigner(a.dir), pub = signer.publicKey.export({type:'spki',format:'der'});
  const sign = b => ({ ...b,windowProof:signer.sign(b) });
  const keyDir = path.join(conf,'window-keys'); fs.mkdirSync(keyDir,{recursive:true});
  fs.writeFileSync(path.join(keyDir,sign({}).windowProof.key + '.pub'),pub);
  const call = (route,b,source='client',params={}) => f.handle(route,b ? 'POST':'GET',new URLSearchParams(params),()=>b,source);
  const name = a.config.name;
  const [status,reg] = await call('/flow/nodes',sign({ action:'add',name,id:name })); assert.equal(status,200);
  const server = http.createServer((req,res) => {
    // 使用 Node 的 HTTP 解析器、节点令牌鉴权和第六批长轮询。空 poll 提前触发截止时间。
    res.setTimeout = (ms, end) => { if (ms) setImmediate(end); return res; };
    f.nodes.http(req,res,req.url,req.headers['x-vpsc-token'],(a,b)=>a===b,false,
      (res,status,b) => { res.writeHead(status); res.end(JSON.stringify(b)); });
  });
  const post = transport(reg.token,17690,{ createConnection:()=>connect(server) });
  const wire = [];
  const worker = agent({ dir:a.dir,token:reg.token,publicKey:signer.publicKey,
    post: async (route,b) => { wire.push([route,b]); return post(route,b); } });
  t.after(()=>{worker.stop(); f._t.saveNow();});
  await worker.step();
  const create = async fields => {
    const [code,b] = await call('/flow/jobs',{ node:name,project:'demo',executor:'codex',mode:'write',prompt:'跑一单',
      model:'demo',verify:'node check.js',needs_approval:true,pre_review:false,batch:false,...fields },'console');
    assert.equal(code,200,b.error); return b;
  };
  const detail = async id => (await call('/flow/job',null,'console',{id}))[1];
  const approve = async id => {
    const d = await detail(id);
    const body = sign({action:'node-approve', id,specHash:proto.specHash(d.start)});
    assert.equal((await call('/flow/window-action',body))[0],200); return body.windowProof;
  };
  return { ...a,f,worker,post,wire,call,sign,create,detail,approve,conf,name,token:reg.token };
}
test('第六批 HTTP 控制面和真实节点往返：派单、窗口开跑、运行、批准合入、提交回执', async t => {
  const a = await setup(t);
  const j = await a.create(); assert.equal(j.status,'awaiting-start');
  const poll = {v:1,running:[]};
  assert.deepEqual((await a.post('poll',poll)).jobs,[]);
  let proof;
  const ui = controller(a.dir,()=>17690,async (route,b) => {
    const signed = a.sign(b); proof = signed.windowProof;
    const [code,reply] = await a.call(route,signed); assert.equal(code,200,reply.error); return reply;
  });
  const d = await a.detail(j.id);
  assert.match(d.start.prompt,/工作流规则/);
  await ui.action({action:'approve', node:d.node,start:d.start});
  await a.worker.step();
  async function drain() {
    const until = Date.now()+60000; // 全量并发跑时 Windows 起 git 和假执行者慢，15 秒不够（终审本机实测）
    while (a.worker.running().length && Date.now()<until) { await a.worker.flush(); await pause(15); }
    assert.deepEqual(a.worker.running(),[]);
  }
  await drain();
  const ready = await a.detail(j.id); assert.equal(ready.status,'awaiting',ready.error);
  assert.ok(a.wire.find(([route,b]) => route === 'events' && b.items.length));
  const [code,res] = await a.call('/flow/window-action',a.sign({action:'approve',id:j.id,sha256:ready.sha256}));
  assert.equal(code,200,res.error); assert.equal(res.status,'applying');
  await a.worker.step(); await drain();
  const done = await a.detail(j.id); assert.equal(done.status,'applied',done.error); assert.equal(done.commit,a.git('rev-parse','HEAD'));
  for (const output of [ui.status(),done,a.wire,fs.readFileSync(path.join(a.conf,'events.jsonl'),'utf8')]) {
    const text = JSON.stringify(output); assert.ok(!text.includes(proof.signature)); assert.ok(!text.includes(a.token));
  }
});
test('控制面拒绝越权、他机窗口、改 spec；自动派单重新批准，24 小时过期取消', async t => {
  const a = await setup(t), j = await a.create();
  const d = await a.detail(j.id);
  const body = {action:'node-approve',id:j.id,specHash:proto.specHash(d.start)};
  for (const source of ['mcp','feishu','client','executor','signal']) assert.equal((await a.call('/flow/action',body,source))[0],403);
  const other = testWindow(a.conf); assert.equal((await a.call('/flow/window-action',other(body)))[0],403);
  assert.equal((await a.call('/flow/window-action',a.sign({...body,specHash:'0'.repeat(64)})))[0],400);
  const job = a.f._t.jobs().find(k => k.id === j.id);
  const proof = await a.approve(j.id);
  job.prompt += ' 改了';
  assert.deepEqual((await a.post('poll',{v:1,running:[]})).jobs,[]);
  assert.equal(job.status,'awaiting-start'); assert.ok(!JSON.stringify(await a.detail(j.id)).includes(proof.signature));
  const [code,s] = await a.call('/flow/schedules',{action:'save',every_minutes:15,node:a.name,project:'demo',executor:'codex',
    cwd:'node:home-pc/demo',mode:'read',prompt:'定时单',title:'定时单'},'console');
  assert.equal(code,200,s.error);
  const [ok,scheduled] = await a.call('/flow/schedules',{action:'run',id:s.id},'console');
  assert.equal(ok,200,scheduled.error); assert.equal(scheduled.status,'awaiting-start');
  job.startWaitAt -= 864e5; await a.f.nodes.tick();
  const cancelled = await a.detail(j.id); assert.equal(cancelled.status,'cancelled'); assert.match(cancelled.error,/没人允许/);
  const [bad] = await a.call('/flow/jobs',{node:a.name,project:'demo',executor:'cursor',prompt:'不支持'});
  assert.equal(bad,400);
});
test('控制面提交假批准或换提示词、项目、命令时，节点只交安全失败回执', async t => {
  const a = await setup(t);
  for (const [n,change] of [
    ['伪造签名',s=>({...s,approval:{...s.approval,signature:'0'.repeat(128)}})],
    ['改项目',s=>({...s,project:'outside'})],['改提示词',s=>({...s,prompt:'不同内容'})],
    ['改验收',s=>({...s,verify:'其他命令'})],['无批准',s=>{delete s.approval;return s;}],
  ]) {
    const job = await a.create({title:n});
    const proof = await a.approve(job.id);
    const worker = agent({dir:a.dir,publicKey:windowSigner(a.dir,false).publicKey,token:a.token,post:async (route,b)=>{
      const reply = await a.post(route,b);
      if (route === 'poll') reply.jobs=reply.jobs.map(change);
      return reply;
    }});
    await worker.step(); await worker.flush();
    for(let i=0;i<100 && worker.running().length;i++) { await worker.flush(); await pause(10); }
    const d=await a.detail(job.id); assert.equal(d.status,'failed',d.error); assert.match(d.error,/本机拒绝/);
    assert.ok(!JSON.stringify(d).includes(proof.signature)); assert.equal(d.round,0); worker.stop();
  }
  assert.ok(!fs.existsSync(path.join(a.root,'output.txt')));
});
test('隧道暂断时保留运行结果，恢复后重交；控制面给的路径没有参与复制和合入', async t => {
  const a=await setup(t), j=await a.create();
  await a.approve(j.id);
  let down=true, attempts=0;
  const worker=agent({dir:a.dir,token:a.token,publicKey:windowSigner(a.dir,false).publicKey,post:async(route,b)=>{
    if(route==='result'){ attempts++; if(down) throw Error('fixture disconnected'); }
    const reply=await a.post(route,b);
    if(route==='poll') for(const s of reply.jobs) Object.assign(s,{cwd:a.conf,path:a.conf});
    return reply;
  }});
  await worker.step();
  for(const until=Date.now()+60000; attempts===0 && Date.now()<until;){await worker.flush(); await pause(15);} // 全量并行时 Windows 起 git 慢，4.5 秒不够
  assert.ok(attempts>0); assert.deepEqual(worker.running(),[{id:j.id,attempt:1}]);
  down=false; await worker.flush();
  assert.equal((await a.detail(j.id)).status,'awaiting');
  assert.deepEqual(worker.running(),[]); assert.ok(!fs.existsSync(path.join(a.conf,'output.txt'))); worker.stop();
});
test('飞书开跑提醒是纯文字卡片，级联升级另建一张等待窗口批准的单', async t => {
  const a=await setup(t), poll={v:1,running:[]};
  const hello = a.wire.find(([route])=>route==='hello')[1];
  await a.post('hello',{...hello,executors:[{id:'claude',models:['mini','standard']},{id:'codex'}]});
  a.f.cfg().verify['node:home-pc/demo']='node check.js';
  const j=await a.create({executor:'claude',model:'',needs_approval:false});
  fs.writeFileSync(path.join(a.conf,'feishu-app.json'),JSON.stringify({appId:'cli_test',secret:'fixture',owner:'fixture-owner',binding:'fixture-binding'}));
  let card;
  const phone=require('../feishu-app.js')({CONF_DIR:a.conf,flow:a.f,fetch:async(url,opts)=>{
    if (url.includes('/messages?')) card=JSON.parse(JSON.parse(opts.body).content);
    return {ok:true,json:async()=>({code:0,tenant_access_token:'fixture',expire:7200})};
  }});
  await phone.notification({ev:'Flow',sid:j.id,msg:'等你允许开跑'});
  assert.match(JSON.stringify(card),/请到电脑控制台允许开跑/); assert.ok(!card.elements.some(e=>e.tag==='action'));
  await a.approve(j.id); const [first]=(await a.post('poll',poll)).jobs;
  assert.equal(first.model,'mini');
  const r=require('./helpers/fake-node.js').fixtureResult(first);
  r.verifies=[{at:1,code:1,out:'需要修复'}];
  await a.post('result',r);
  const next=a.f._t.jobs().find(k=>k.parent===j.id);
  assert.equal(next.status,'awaiting-start'); assert.deepEqual((await a.post('poll',poll)).jobs,[]);
  const d=await a.detail(next.id); assert.equal(d.start.carry.sha256,r.sha256); assert.match(d.start.prompt,/需要修复/);
  phone.stop();
});
test('看板队员评论续做重新批准', {skip:process.platform==='win32' && '看板第六批控制面的 cwd 校验使用 VPS Linux 路径'}, async t=>{
  const a=await setup(t);
  const repo=path.join(path.dirname(path.dirname(a.conf)),'board'); fs.mkdirSync(repo);
  const member={action:'create',name:'家里',executor:'claude',model:'demo',node:a.name,project:'demo'};
  assert.equal((await a.call('/board/members',member,'console'))[0],200);
  let [code,ticket]=await a.call('/board/tickets',{title:'修改',mode:'write',verify:'node check.js',cwd:repo,ifVersion:0},'console');
  assert.equal(code,200,ticket.error);
  const act=async(action,fields)=>{[code,ticket]=await a.call('/board/ticket',{action,id:ticket.id,ifVersion:ticket.version,...fields},'console');assert.equal(code,200,ticket.error);};
  await act('move',{status:'todo'}); await act('assign',{assignee:{kind:'executor',who:'claude',member:'家里'}});
  const first=a.f._t.jobs().find(j=>j.ticket===ticket.id); assert.equal(first.status,'awaiting-start');
  await a.approve(first.id); const [spec]=(await a.post('poll',{v:1,running:[]})).jobs;
  await act('comment',{text:'再补测试',trigger:'join'});
  await a.post('result',require('./helpers/fake-node.js').fixtureResult(spec));
  const follow=a.f._t.jobs().find(j=>j.ticket===ticket.id && j.id!==first.id);
  assert.equal(follow.status,'awaiting-start'); assert.match((await a.detail(follow.id)).start.prompt,/再补测试/);
});

test('失联对账只终止旧 attempt，释放并发后可用原批准重派', async t => {
  const a = await setup(t);
  a.scenario({ timeout: true });
  const first = await a.create(), second = await a.create();
  await a.approve(first.id);
  await a.approve(second.id);
  await a.worker.step();
  const current = a.f._t.jobs().find(j => j.id === first.id);
  // 模拟第一单租约已经回收，第二单尚在同一节点正常执行。
  current.nodeAttempt++;
  current.status = 'queued';
  await a.worker.step();
  assert.deepEqual(a.worker.running(), [{ id: second.id, attempt: 1 }]);
  a.scenario({});
  await a.worker.step();
  assert.ok(a.worker.running().some(r => r.id === first.id && r.attempt === 2));
  for (const id of [first.id, second.id]) await a.call('/flow/action', { action: 'cancel', id });
  await a.worker.step();
  const until = Date.now() + 60000;
  while (a.worker.running().length && Date.now() < until) { await a.worker.flush(); await pause(20); }
  assert.deepEqual(a.worker.running(), []);
  assert.deepEqual(fs.readdirSync(path.join(a.dir, 'work')), []);
});

test('自动预审返工另建待批准单，旧批准不能启动新一轮', async t => {
  const a = await setup(t);
  const parent = await a.create();
  await a.approve(parent.id);
  const poll = { v: 1, running: [] };
  const [spec] = (await a.post('poll', poll)).jobs;
  await a.post('result', require('./helpers/fake-node.js').fixtureResult(spec));
  const job = a.f._t.jobs().find(j => j.id === parent.id);
  job.autoRework = { state: 'pending', at: Date.now(), note: '补齐测试' };
  await a.f._t.reworkTick();
  const child = a.f._t.jobs().find(j => j.autoReworkOf === job.id);
  assert.equal(child?.status, 'awaiting-start');
  assert.deepEqual((await a.post('poll', poll)).jobs, []);
  const detail = await a.detail(child.id);
  assert.match(detail.start.prompt, /补齐测试/);
  assert.notEqual(proto.specHash(detail.start), proto.specHash(spec));
});

test('#85 主单拒绝后，名下还没开跑的预审自动取消；自动合并后的预审不动', async t => {
  const a = await setup(t);
  const parent = await a.create();
  await a.approve(parent.id);
  const [spec] = (await a.post('poll', { v: 1, running: [] })).jobs;
  await a.post('result', require('./helpers/fake-node.js').fixtureResult(spec));
  const job = a.f._t.jobs().find(j => j.id === parent.id);
  assert.equal(job.status, 'awaiting');
  const review = async of => {
    const r = await a.f._t.create({ node: of.node, project: of.project, executor: 'codex', role: 'review', mode: 'read', prompt: '审一遍', title: '预审 · ' + of.title, from: 'claude', via: '自动预审', reviewOf: of.id });
    of.review = { id: r.id, executor: 'codex', verdict: '', at: Date.now() };
    return a.f._t.jobs().find(j => j.id === r.id);
  };
  const r1 = await review(job);
  assert.equal(r1.status, 'awaiting-start');
  // 主单还在等批准：预审照常挂着
  await a.f._t.orphanReviewTick();
  assert.equal(r1.status, 'awaiting-start');
  const [code, res] = await a.call('/flow/action', { id: job.id, action: 'reject' }, 'console');
  assert.equal(code, 200, res.error);
  assert.equal(r1.status, 'cancelled');
  assert.match(r1.log, /主单已拒绝.*自动取消/);
  assert.equal(job.review.dropped, '主单已拒绝');
  assert.match(job.log, new RegExp('预审 ' + r1.id + ' 还没开跑'));
  // 自动合并（没人处理过）后派的预审要留着，预审没过还要靠它自动返工
  job.status = 'applied'; delete job.userActed;
  const r2 = await review(job);
  await a.f._t.orphanReviewTick();
  assert.equal(r2.status, 'awaiting-start');
  job.userActed = Date.now(); // 你撤销 / 批准过
  await a.f._t.orphanReviewTick();
  assert.equal(r2.status, 'cancelled');
});

test('事件请求未返回时停用配置仍会中止传输和执行者', async t => {
  const a = await setup(t);
  a.scenario({ timeout: true });
  const j = await a.create();
  await a.approve(j.id);
  let pending = false;
  const worker = agent({
    dir: a.dir, publicKey: windowSigner(a.dir, false).publicKey, token: a.token,
    post(route, body, signal) {
      if (route !== 'events') return a.post(route, body);
      pending = true;
      return new Promise((_, reject) => {
        if (signal.aborted) reject(Error('已停用'));
        else signal.addEventListener('abort', () => reject(Error('已停用')), { once: true });
      });
    },
  });
  t.after(() => worker.stop());
  await worker.step();
  let flush;
  const deadline = Date.now() + 60000;
  while (!pending && Date.now() < deadline) { flush = worker.flush(); await pause(20); }
  assert.ok(pending);
  require('../../local/node-config.js').save(a.dir, { ...a.config, enabled: false });
  await worker.flush();
  await flush;
  const until = Date.now() + 60000;
  while (fs.readdirSync(path.join(a.dir, 'work')).length && Date.now() < until) await pause(20);
  assert.deepEqual(fs.readdirSync(path.join(a.dir, 'work')), []);
});

test('执行者报错含节点令牌、窗口种子或批准签名时，只交安全失败回执', async t => {
  const a = await setup(t);
  const signer = windowSigner(a.dir, false);
  const seed = require('../../local/caller-auth.js').readSecret(a.dir, 'window-signing.key', false, true);
  const outgoing = [];
  const worker = agent({
    dir: a.dir, token: a.token, publicKey: signer.publicKey, privateText: signer.privateText,
    post(route, body) { outgoing.push(body); return a.post(route, body); },
  });
  t.after(() => worker.stop());
  for (const field of ['token', 'key', 'signature']) {
    const j = await a.create(), proof = await a.approve(j.id);
    const secret = { token: a.token, key: seed, signature: proof.signature }[field];
    a.scenario({ error: secret });
    await worker.step();
    const deadline = Date.now() + 60000;
    while (worker.running().length && Date.now() < deadline) { await worker.flush(); await pause(20); }
    await worker.flush(); // 跑完那一刻的回执可能还没交：满负载时循环先退出，状态还停在 running
    const d = await a.detail(j.id);
    assert.equal(d.status, 'failed');
    assert.match(d.error, /^本机拒绝：输出含私密字段$/);
    for (const text of [JSON.stringify(d), JSON.stringify(outgoing), fs.readFileSync(path.join(a.dir,'node-status.json'),'utf8')])
      assert.ok(!text.includes(secret), field);
  }
});

test('合入提交已写入而回执仍在途时，迟到的取消保留实际提交号', async t => {
  const a = await setup(t);
  const j = await a.create();
  await a.approve(j.id);
  await a.worker.step();
  const until = Date.now() + 60000;
  while (a.worker.running().length && Date.now() < until) { await a.worker.flush(); await pause(20); }
  const ready = await a.detail(j.id);
  assert.equal(ready.status, 'awaiting');
  await a.call('/flow/window-action', a.sign({ action: 'approve', id: j.id, sha256: ready.sha256 }));
  const worker = agent({
    dir: a.dir, token: a.token, publicKey: windowSigner(a.dir, false).publicKey,
    async post(route, body) {
      if (route === 'applied') {
        assert.equal(a.git('rev-parse', 'HEAD'), body.commit);
        assert.equal((await a.call('/flow/action', { action: 'cancel', id: j.id }))[0], 200);
      }
      return a.post(route, body);
    },
  });
  t.after(() => worker.stop());
  await worker.step();
  const deadline = Date.now() + 60000;
  while (worker.running().length && Date.now() < deadline) { await worker.flush(); await pause(20); }
  const done = await a.detail(j.id);
  assert.equal(done.status, 'applied');
  assert.equal(done.commit, a.git('rev-parse', 'HEAD'));
});

test('hello 排除检测失败和未登录的执行者，poll 等候间撤下执行者会在本机拒跑', async t => {
  const a = await setup(t);
  let reconfigure = false;
  const worker = agent({
    dir: a.dir, token: a.token, publicKey: windowSigner(a.dir, false).publicKey,
    inspect: async cfg => ({
      codex: { installed: Boolean(cfg.executors.codex.bin), loggedIn: true },
      claude: { installed: true, loggedIn: false }, agy: { installed: false, loggedIn: true },
    }),
    async post(route, body) {
      const reply = await a.post(route, body);
      if (route === 'poll' && reconfigure) {
        require('../../local/node-config.js').save(a.dir, { ...a.config,
          executors: { ...a.config.executors, codex: { bin: '' } } });
      }
      return reply;
    },
  });
  t.after(() => worker.stop());
  await worker.step();
  assert.deepEqual(a.f.nodes.describe(a.name).executors, [{ id: 'codex' }]);
  const [unsupported] = await a.call('/flow/jobs', { node: a.name, project: 'demo', executor: 'claude', prompt: '检查' });
  assert.equal(unsupported, 400);
  const j = await a.create(); await a.approve(j.id);
  reconfigure = true;
  await worker.step();
  const deadline = Date.now() + 60000;
  while (worker.running().length && Date.now() < deadline) { await worker.flush(); await pause(20); }
  const d = await a.detail(j.id);
  assert.equal(d.status, 'failed');
  assert.match(d.error, /本机拒绝：执行者未通过检测/);
  assert.equal(d.round, 0);
});

test('远程锁在建单前向节点核对提交，开跑签名包含锁', async t => {
  const a = await setup(t);
  for (const name of ['缺少的验收', 'check.js']) {
    const pending = a.call('/flow/jobs', { node: a.name, project: 'demo', executor: 'codex', mode: 'write',
      prompt: '修复', verify: 'node check.js', lock: [name], batch: false }, 'mcp');
    await a.worker.step();
    const [code, job] = await pending;
    if (name === 'check.js') {
      assert.equal(code, 200, job.error);
      const { start } = await a.detail(job.id);
      assert.deepEqual(start.lock, [name]);
      assert.notEqual(proto.specHash(start), proto.specHash({ ...start, lock: [] }));
    } else {
      assert.equal(code, 400); assert.match(job.error, /锁定的验收文件不存在：缺少的验收/);
      assert.equal(a.f._t.jobs().length, 0);
    }
  }
});

test('Windows 本机网关可给只安装未登录的 OpenCode 派单；回执、补丁和心跳过滤本单凭据', async t => {
  const a = await setup(t);
  const groups = { mid: [{ ref: 'paid/m', free: false }] };
  const usage = { requests: 1, tokens: 2, amount: 0 };
  const alias = require('crypto').randomUUID(), secret = require('crypto').randomUUID();
  const sent = []; let ran = false, finished = false;
  const worker = agent({ dir: a.dir, token: a.token, publicKey: windowSigner(a.dir, false).publicKey, hostPlatform: 'win32',
    inspect: () => ({ opencode: { installed: true, loggedIn: false } }),
    gatewayService: { dir: a.dir, status: () => ({ state: 'running', port: 9876 }), routes: () => groups, ensure() {}, stop() {} },
    leaseFactory: () => ({ recover() {}, receipts: () => [], acknowledge() {}, start: () => ({ alias,
      sensitive: text => text.includes(secret) }), finish: () => { finished = true; return usage; } }),
    gatewaySync: () => Promise.resolve([]),
    runJob: async opts => {
      ran = opts.gateway.alias === alias;
      opts.emit({ kind: 'answer', text: secret });
      return { v: 1, id: opts.spec.id, attempt: 1, status: 'ok', answer: secret, rounds: 1, verifies: [], files: [] };
    },
    async post(route, b) { sent.push(b); return a.post(route,b); } });
  t.after(() => worker.stop());
  await worker.step();
  const j = await a.create({ executor: 'opencode', mode: 'read', model: 'vpsc/group/mid' });
  await a.approve(j.id); await worker.step();
  const until = Date.now() + 5000;
  while (worker.running().length && Date.now() < until) { await worker.flush(); await pause(10); }
  const result = await a.detail(j.id);
  assert.ok(ran && finished);
  assert.equal(result.status, 'failed');
  assert.deepEqual(result.gateway, usage);
  for (const text of [JSON.stringify(sent), JSON.stringify(result), fs.readFileSync(path.join(a.conf,'flow/jobs.json'), 'utf8')])
    assert.ok(!text.includes(secret) && !text.includes(alias));
});

test('子网关上线立即回收孤儿，无须等正在等待的控制面长轮询', async t => {
  const a = await setup(t);
  const mod = require('../node-gateway.js');
  let ready, port = 0, recovered = 0, release, polling;
  const waiting = new Promise(r => { polling = r; });
  t.mock.method(mod, 'supervise', (_dir, opts) => {
    ready = () => { port = 8765; opts.changed({ state: 'running', port }); };
    return { dir: a.dir, ensure() {}, port: () => port, status: () => port ? { state: 'running',port } : { state: 'unconfigured' },
      routes: () => ({}), stop() {} };
  });
  const worker = agent({ dir: a.dir, inspect: () => ({}),
    leaseFactory: () => ({ async recover() { recovered++; }, receipts: () => [], acknowledge() {} }),
    async post(route) {
      if (route === 'hello') return { leaseMs: 90000 };
      polling(); return new Promise(r => { release = () => r({ jobs: [], cancel: [], apply: [] }); });
    } });
  const step = worker.step(); await waiting;
  try {
    ready();
    await waitFor(() => recovered === 1, { timeout: 5000, step: 10, message: '等待子网关上线回收孤儿超时' });
    assert.equal(recovered, 1);
  }
  finally { release(); await step; worker.stop(); }
});

test('回环指定共用控制面后，合账隧道离线仍向本机轮询，连回补报', async t => {
  const a = await setup(t);
  const rows = [{ account: 'a'.repeat(64), epoch: require('crypto').randomUUID(), events: [] }];
  const synced = [], polls = [];
  let online = false;
  const worker = agent({ dir: a.dir, hostPlatform: 'win32', inspect: () => ({}),
    gatewayService: { state: 'running', dir: a.dir, planControlPort: () => 17690, status: () => ({ state: 'running', port: 9000 }),
      routes: () => ({}), ensure() {}, stop() {} },
    leaseFactory: () => ({ recover() {}, receipts: () => [], acknowledge() {} }),
    gatewaySync: async (method, body) => { if (method === 'GET') return rows; synced.push(body); },
    planTransport: () => async (route, msg) => {
      assert.equal(route, 'plan-sync'); assert.deepEqual(msg, { v: 1, planSync: rows });
      if (!online) throw Error('offline');
      return { planSync: { accounts: [] } };
    },
    async post(route, b) {
      if (route === 'hello') return { leaseMs: 90000 };
      polls.push(b); return { jobs: [], cancel: [], apply: [] };
    } });
  t.after(() => worker.stop());
  await worker.step();
  await waitFor(() => synced.length >= 1, { timeout: 5000, step: 10, message: '等待离线状态同步超时' });
  online = true; await worker.step();
  await waitFor(() => synced.length >= 2, { timeout: 5000, step: 10, message: '等待连回补报同步超时' });
  assert.deepEqual(synced, [{ offline: true }, { accounts: [] }]);
  assert.equal(polls.length, 2); assert.ok(polls.every(p => !p.planSync));
});

test('节点认出登录失败后下次登记撤下执行者，重连保持，重新登录才恢复', async t => {
  const a = fixture(t), signer = windowSigner(a.dir);
  let revision = 'old', job, finished;
  const result = new Promise(resolve => { finished = resolve; });
  const hellos = [];
  const worker = agent({ dir: a.dir, publicKey: signer.publicKey, hostPlatform: 'win32', owner: a.temp,
    loginRevision: () => revision,
    inspect: async () => ({ codex: { installed: true, loggedIn: true } }),
    post: async (route, body) => {
      if (route === 'hello') { hellos.push(body); return { leaseMs: 90000 }; }
      if (route === 'result') finished(body);
      const jobs = job ? [job] : []; job = null;
      return { jobs, cancel: [], apply: [] };
    },
    runJob: async ({ spec }) => ({ v: 1, id: spec.id, attempt: 1, status: 'failed', error: '登录过期',
      runSlot: 'default', runUsage: { ms: 1, tokens: 0, warned: false }, failure: { kind: 'auth' }, answer: '', files: [], verifies: [], rounds: 1 }) });
  t.after(() => worker.stop());
  job = { ...a.spec, budget: { hardMs: 60000, warnMs: 30000 } };
  job.approval = signer.sign({ action: 'node-approve', id: job.id, specHash: proto.specHash(job) });
  await worker.step(); const r = await result; assert.equal(r.failure.kind, 'auth');
  await worker.step(); assert.deepEqual(hellos.at(-1).executors, []);
  await worker.step(); assert.deepEqual(hellos.at(-1).executors, []);
  revision = 'relogin'; await worker.step(); assert.deepEqual(hellos.at(-1).executors, [{ id: 'codex' }]);
});

test('断线硬停后的半截补丁随节点重启交回，不重新运行执行者', async t => {
  const a = fixture(t), signer = windowSigner(a.dir), { createHash } = require('node:crypto');
  const bytes = Buffer.from('partial diff');
  let launches = 0;
  const s = { ...a.spec, budget: { hardMs: 30000, warnMs: 20000 } };
  s.approval = signer.sign({ action: 'node-approve', id: s.id, specHash: proto.specHash(s) });
  for (const attempt of [1, 2]) {
    let received, done;
    const delivered = new Promise(resolve => { done = resolve; });
    const worker = agent({ dir: a.dir, publicKey: signer.publicKey, hostPlatform: 'win32',
      inspect: async () => ({ codex: { installed: true, loggedIn: true } }),
      post: async (route, body) => {
        if (route === 'hello') return { leaseMs: 90000 };
        if (route === 'poll') return { jobs: [{ ...s, attempt }], cancel: [], apply: [] };
        if (route === 'result') {
          received = body; done();
          if (attempt === 1) throw Error('offline');
        }
        return {};
      },
      runJob: async ({ spec }) => {
        launches++;
        return { v: 1, id: spec.id, attempt, status: 'failed', error: '到预算', answer: '', verifies: [], rounds: 1,
          runUsage: { ms: 30000, tokens: 7, warned: true }, failure: { kind: 'budget' },
          files: [{ st: 'A', path: 'partial', add: 1, del: 0, bin: false }],
          patch: bytes.toString('base64'), sha256: createHash('sha256').update(bytes).digest('hex') };
      } });
    await worker.step(); await delivered; await worker.flush(); worker.stop();
    assert.equal(received.attempt, attempt); assert.equal(received.patch, bytes.toString('base64'));
    assert.equal(received.runUsage.tokens, 7);
  }
  assert.equal(launches, 1);
});

test('节点登记和本地状态都只保留可公布的模型名', async t => {
  const a = fixture(t), marker = 'sk-' + 'fixture'.repeat(3), sent = [];
  const worker = agent({ dir: a.dir, hostPlatform: 'win32',
    inspect: () => ({ codex: { installed: true, loggedIn: true, models: ['demo', marker], detail: marker } }),
    post: async (route, body) => {
      sent.push(body);
      return route === 'hello' ? { leaseMs: 90000 } : { jobs: [], apply: [], cancel: [] };
    } });
  t.after(() => worker.stop()); await worker.step();
  assert.deepEqual(sent[0].executors, [{ id: 'codex', models: ['demo'] }]);
  assert.ok(!fs.readFileSync(path.join(a.dir, 'node-status.json'), 'utf8').includes(marker));
});
