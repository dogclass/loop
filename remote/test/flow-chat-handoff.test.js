'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { deferred } = require('./helpers/deferred.js');
const { waitFor } = require('./helpers/wait-for.js');
const cp = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const flowChat = require('../flow-chat.js');
const { ID } = require('../flow-chat-agy.js');

function fixture(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'chat-handoff-')));
  const conf = path.join(home,'conf'), runs = [], children = [];
  fs.mkdirSync(path.join(conf,'flow'),{recursive:true});
  const state = { loggedIn:true };
  const chat = flowChat({HOME:home,CONF_DIR:conf,NAME_RE:/^[\w-]+$/,platformName:'win32',bin:'fake-claude',
    agy:{bin:'fake-agy',platformName:'win32',loggedIn:()=>state.loggedIn,cleanUpdater:()=>{}},
    local:{dirs:()=>[home],env:{}},getCfg:()=>({chatAuto:false}),accounts:{
      async select(j) { if (state.gate) { state.enter.resolve(); await state.gate.promise; } return {slot:j.account || 'default'}; },
      async finish() {},
    },
    spawn(cmd,args,opts) {
      if (cmd === 'fake-agy') {
        const child = cp.spawn(process.execPath,[path.join(__dirname,'helpers/acp-agent.js'),'agy-plain-reply','plain',path.join(home,'trace')],opts);
        children.push(child);
        return child;
      }
      const child = new EventEmitter(); child.stderr = new EventEmitter(); child.stdout = new EventEmitter();
      runs.push({cmd,args,child});
      if (cmd === 'fake-claude') setImmediate(()=>{
        child.stdout.emit('data',JSON.stringify({type:'result',result:'Claude 已回复',session_id:'claude-sid'})+'\n');
        child.emit('exit',0);
      });
      return child;
    }});
  const call = (body,source='console')=>chat.handle('/flow/chat','POST',null,()=>body,source);
  const get = async id=>(await chat.handle('/flow/chat','GET',new URLSearchParams({id})))[1];
  async function done(id,predicate=()=>true) {
    const end = Date.now()+10000;
    while (Date.now()<end) { const c=await get(id); if (!c.running && predicate(c)) return c; await delay(10); }
    assert.fail('等待对话结束超时');
  }
  t.after(async()=>{
    await waitFor(()=>children.every(c=>c.exitCode!==null || c.signalCode!==null),{timeout:5000,step:10,message:'等待 ACP 子进程退出超时'});
    await fs.promises.rm(home,{recursive:true,force:true,maxRetries:20,retryDelay:50});
  });
  return {call,get,done,state,runs,home,chat};
}
for (const target of [ID,'claude']) test('跨家交给 '+target+'，摘要、排队和从旧对话发送',async t=>{
  const {call,get,done,state,runs,home} = fixture(t), oldMaster = target===ID?'claude':ID;
  const [,old] = await call({action:'send',master:oldMaster,cwd:home,text:'用户需求'});
  await done(old.id);
  const handoff = {action:'handoff',id:old.id,master:target,model:'opus'};
  const [opened] = await call({action:'terminal',id:old.id}); assert.equal(opened,200);
  assert.equal((await call(handoff))[0],409); runs.at(-1).child.emit('exit',0);
  await done(old.id,c=>!c.terminalOpen);
  state.enter=deferred(); state.gate=deferred();
  const moving=call(handoff); await state.enter.promise;
  assert.equal((await call(handoff))[0],409);
  assert.deepEqual((await call({action:'send',id:old.id,text:'排队消息'}))[1].queue,['排队消息']);
  state.gate.resolve(); delete state.gate;
  const [code,next] = await moving; assert.equal(code,200,next.error); assert.equal(next.master,target);
  const fresh = await done(next.id,c=>c.msgs.some(m=>m.role==='user' && m.text==='排队消息'));
  const first = fresh.msgs.find(m=>m.role==='user');
  assert.ok(first.text.includes('之前是'+(target===ID?'Claude':'反重力')+'主控'));
  assert.match(first.text,/默认账号/); assert.match(first.text,/用户需求/);
  assert.equal((await get(old.id)).autoNext,next.id); assert.deepEqual((await get(old.id)).queue,[]);
  if (target==='claude') {
    const args=runs.find(r=>r.cmd==='fake-claude').args;
    assert.equal(args[args.indexOf('--model')+1],'opus'); assert.ok(!args.includes('--resume'));
  }
  const [,forwarded] = await call({action:'send',id:old.id,text:'接着来'}); assert.equal(forwarded.id,next.id);
  await done(next.id);
});

test('目标未登录或来自飞书时保留原对话',async t=>{
  const {call,done,state,home,chat,get} = fixture(t);
  const [,old] = await call({action:'send',text:'查进度',cwd:home}); await done(old.id);
  const b={action:'handoff',id:old.id,master:ID};
  state.loggedIn=false;
  const [,masters] = await chat.handle('/flow/masters','GET');
  assert.equal(masters.list.find(m=>m.id===ID).available,false);
  const [code,why] = await call(b); assert.equal(code,400); assert.match(why.error,/不可用/);
  state.loggedIn=true;
  assert.equal((await call(b,'feishu'))[0],400);
  const [,phone]=await call({action:'send',text:'飞书对话',cwd:home},'feishu');
  await done(phone.id); assert.equal((await call({...b,id:phone.id}))[0],400);
  assert.equal((await get(old.id)).autoNext,undefined);
});
