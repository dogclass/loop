'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { setImmediate: tick } = require('node:timers/promises');
const flow = require('../flow.js');
const { checkScope, readView } = require('../flow-view.js');
const { gitRepo } = require('./helpers/git-fixture.js');
const { testWindow } = require('./fixtures/window.js');
const { applyJob, remember, revertJob } = require('../../local/node-apply.js');
const { controller } = require('../../local/node-console.js');
const digest = b => crypto.createHash('sha256').update(b).digest('hex');
const put = (file, data) => fs.writeFileSync(file, data);
function fixture(t, initial = { '行.txt': '原文\n', other: 'base\n' }, options) {
  const temp = fs.realpathSync.native(fs.mkdtempSync(path.join(process.platform === 'win32' ? os.homedir() : os.tmpdir(), 'review5-')));
  const home = path.join(temp, 'home'), dir = path.join(home, 'conf'), root = path.join(temp, '项目');
  fs.mkdirSync(dir, { recursive: true });
  const cleanup = [];
  const previous = Object.fromEntries(['HOME','USERPROFILE','GIT_CONFIG_GLOBAL','GIT_CONFIG_NOSYSTEM'].map(k => [k, process.env[k]]));
  Object.assign(process.env, { HOME: home, USERPROFILE: home, GIT_CONFIG_GLOBAL: path.join(home, '.gitconfig'), GIT_CONFIG_NOSYSTEM: '1' });
  t.after(() => {
    for (const fn of cleanup.reverse()) fn();
    for (const [k,v] of Object.entries(previous)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5 });
  });
  const project = { id: 'demo', path: root, label: '项目' }, config = { projects: [project] };
  gitRepo(root, initial, { localAuthor: true, autocrlf: false, ...options });
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: ['ignore','pipe','pipe'] }).toString().trimEnd();
  const write = (p, data) => put(path.join(root, p), data);
  const read = p => fs.readFileSync(path.join(root, p));
  function record(id, files) {
    const commit = git('rev-parse','HEAD');
    const bytes = execFileSync('git', ['diff-tree','--root','--no-commit-id','-r','-p','--binary','-M',commit], { cwd: root, stdio: ['ignore','pipe','pipe'] });
    const sha256 = digest(bytes);
    const spec = { id: 'request-' + id, job: id, project: 'demo', attempt: 1, commit, sha256,
      msg: 'Revert "' + git('log','-1','--format=%s') + '"\n\nThis reverts commit ' + commit + '.' };
    remember(dir, { id, attempt: 1 }, project, { files, sha256 });
    const file = path.join(dir,'node-results', digest(JSON.stringify([id,1])) + '.json');
    const rec = JSON.parse(fs.readFileSync(file)); put(file, JSON.stringify({ ...rec, commit }));
    return { spec, file, bytes, files };
  }
  return { dir, home, root, git, write, read, record, cleanup, project, config, undo: spec => revertJob(dir, spec, config) };
}
test('B1 中文重命名、CRLF、二进制、幂等重送与 reflog 续上', async t => {
  const r = fixture(t, { '旧名': '甲\r\n乙\r\n', bin: Buffer.from([0,1,2]), other: 'base', 'crlf.txt': 'before\r\n', '.gitattributes': 'crlf.txt text eol=crlf\n' });
  r.git('mv','旧名','新名'); r.write('bin', Buffer.from([0,255])); r.write('crlf.txt','after\r\n');
  r.git('commit','-qam','本单');
  const { spec, file } = r.record('one', [{ from: '旧名', path: '新名' }, { path: 'bin' }, { path: 'crlf.txt' }]);
  const before = fs.readFileSync(file);
  r.write('other','保留暂存'); r.git('add','other'); r.write('other','保留工作区');
  const [a,b] = await Promise.all([r.undo(spec), r.undo(spec)]);
  assert.equal(a.ok,true,a.error); assert.deepEqual(b,a);
  assert.equal(a.commit, r.git('rev-parse','HEAD')); assert.equal(r.git('log','-1','--format=%B'), spec.msg);
  assert.equal(r.read('crlf.txt').toString(),'before\r\n'); assert.equal(r.read('旧名').toString(),'甲\r\n乙\r\n'); assert.deepEqual(r.read('bin'), Buffer.from([0,1,2]));
  assert.equal(fs.existsSync(path.join(r.root,'新名')),false);
  assert.equal(r.git('show',':other'),'保留暂存'); assert.equal(r.read('other').toString(),'保留工作区');
  put(file,before); // 提交成功，模拟记录尚未来得及落盘
  assert.deepEqual(await r.undo(spec),a); assert.equal(JSON.parse(fs.readFileSync(file)).revertCommit, a.commit);
  assert.equal(r.git('rev-list','--count','HEAD'),'3');
});
test('B1 根提交撤销以及 apply/revert 同项目排队', async t => {
  const r = fixture(t, { a: '原文\n' });
  const { spec } = r.record('first', [{ path: 'a' }]);
  r.write('a','修改\n');
  const patch = execFileSync('git', ['diff','--binary'], { cwd: r.root, stdio: ['ignore','pipe','pipe'] }); r.write('a','原文\n');
  const s = { v: 1, id: 'second', attempt: 1, project: 'demo', commitMsg: '二', sha256: digest(patch), patch: patch.toString('base64') };
  remember(r.dir,s,r.project,{ files: [{ path: 'a' }], sha256: s.sha256 });
  let start, release;
  const started = new Promise(resolve => { start = resolve; }), gate = new Promise(resolve => { release = resolve; });
  const applying = applyJob(r.dir,s,r.config,undefined,{ apply: async () => {
    start(); await gate; r.write('a','修改\n'); r.git('add','a');
  } });
  await started;
  const undo = r.undo(spec); release();
  const second = await applying; assert.equal(second.ok,true,second.error);
  const appliedFile = path.join(r.dir,'node-results',digest(JSON.stringify([s.id,1]))+'.json');
  const interrupted = JSON.parse(fs.readFileSync(appliedFile)); delete interrupted.commit;
  put(appliedFile,JSON.stringify(interrupted));
  assert.equal((await applyJob(r.dir,s,r.config)).commit,second.commit);
  assert.equal(JSON.parse(fs.readFileSync(appliedFile)).commit,second.commit);
  assert.equal((await undo).ok,false); // 排队后才看到第二单的提交
  assert.equal((await r.undo({ ...spec, job: s.id, sha256: s.sha256, commit: second.commit, msg: '撤回二' })).ok,true);
  assert.equal((await r.undo(spec)).ok,true);
  assert.equal(fs.existsSync(path.join(r.root,'a')),false);
});
test('B1 拒绝记录不符、非祖先、脏路径和反打冲突；提交失败还原索引和工作区', async t => {
  const r = fixture(t); r.write('行.txt','本单\n'); r.git('commit','-qam','一');
  const { spec, file } = r.record('one',[{ path: '行.txt' }]);
  for (const alt of [{ job:'unknown' }, { sha256:'0'.repeat(64) }, { commit:'a'.repeat(40) }])
    assert.match((await r.undo({ ...spec, ...alt })).error,/记录/);
  const original = JSON.parse(fs.readFileSync(file));
  for (const alt of [{ root:r.dir },{ project:'other' }]) {
    put(file, JSON.stringify({ ...original,...alt })); assert.match((await r.undo(spec)).error,/记录/);
  }
  put(file,JSON.stringify(original));
  r.git('switch','--detach','HEAD^'); assert.match((await r.undo(spec)).error,/不包含本单/);
  r.git('switch','--detach',spec.commit);
  r.write('行.txt','手改'); assert.match((await r.undo(spec)).error,/没提交/);
  r.git('commit','-qam','后续'); assert.match((await r.undo(spec)).error,/补丁与当前文件对不上/);
  assert.equal(r.read('行.txt').toString(),'手改');
  r.git('switch','--detach',spec.commit);
  // 用提交钩子让真正的 git commit 失败（空提交人现在会被「回环」身份顶上，不再失败）
  put(path.join(r.root,'.git','hooks','pre-commit'),'#!/bin/sh\nexit 1\n'); fs.chmodSync(path.join(r.root,'.git','hooks','pre-commit'),0o755);
  r.write('other','暂存'); r.git('add','other');
  const tree = r.git('write-tree');
  assert.match((await r.undo(spec)).error,/撤销提交失败，已还原/);
  assert.equal(r.git('write-tree'),tree); assert.equal(r.read('行.txt').toString(),'本单\n'); assert.equal(r.git('rev-parse','HEAD'),spec.commit);
});
test('B3 工作区与根提交、SHA 两端校验、日志、预览截断和只读边界', async t => {
  const r = fixture(t);
  const idx = path.join(r.root,'.git','index');
  r.write('不跟踪','ONLY-UNTRACKED'); r.write('行.txt','新'.repeat(330001));
  const bytes = fs.readFileSync(idx), head = r.git('rev-parse','HEAD');
  const work = await readView(r.root,'work');
  assert.deepEqual(work.untracked,['不跟踪']); assert.ok(!work.patch.includes('ONLY-UNTRACKED'));
  assert.equal(work.previewCut,true); assert.equal(work.patch.length,300000);
  assert.deepEqual(work.fileList,[{ st:'M', path:'行.txt', add:1, del:1, bin:false }]);
  assert.deepEqual(fs.readFileSync(idx),bytes); assert.equal(r.git('rev-parse','HEAD'),head);
  const commit = await readView(r.root,'commit',head.slice(0,8));
  assert.ok(commit.patch.includes('原文')); assert.equal(commit.commits[0].sha,head);
  for (let i = 0; i < 30; i++) r.git('commit','--allow-empty','-qm','log ' + i);
  const recent = (await readView(r.root,'commit',head)).commits;
  assert.equal(recent.length,30); assert.equal(recent[0].subject,'log 29'); assert.equal(recent.at(-1).subject,'log 0');
  assert.equal(commit.commits[0].author,'test'); assert.ok(!JSON.stringify(commit).includes('@example'));
  for (const sha of ['HEAD','../../outside','a'.repeat(41),'--help']) {
    assert.throws(() => checkScope('commit',sha),/十六进制/);
    await assert.rejects(readView(r.root,'commit',sha),/十六进制/);
  }
  await assert.rejects(readView(r.root,'commit','deadbee'),/找不到/);
  await assert.rejects(readView(r.dir,'work'),/Git 仓库/);
  await assert.rejects(readView(path.join(r.dir,'missing'),'work'),/目录不存在/);
});
function control(t, r, name) {
  const loop = name === 'local-pc';
  const f = flow({ HOME:r.home, CONF_DIR:r.dir, localControl:loop, edition:loop ? 'loop' : 'personal' },
    { noTimers:true, offlineExecutors:true });
  const sign = testWindow(r.dir);
  const call = (route, body, query = {}, source = 'console') => f.handle('/flow/' + route, body ? 'POST' : 'GET', new URLSearchParams(query), () => body, source);
  const post = (route,b) => f.nodes.handle(name, '/node/' + route, b);
  const list = f._t.jobs();
  const add = (id, fields = {}) => {
    const j = { id, mode:'write', status:'applied', title:id, prompt:'任务', executor:'codex', createdAt:1, from:'page', log:'', files:[], root:r.root,
      cwd:name ? 'node:' + name + '/demo' : r.root, ...(name && { node:name, nodeAttempt:1,project:'demo' }), ...fields };
    list.push(j); return j;
  };
  const api = {
    f, list, sign, add, call, post, poll:() => post('poll',{ v:1,running:[] }),
    action:(id, action, fields = {}, signed = true, source = 'console') => {
      const b = { id,action,...fields }; return call('action',signed ? sign(b) : b,{},source);
    },
    hello:(caps = { viewCheck:true,revertCheck:true }) => post('hello',{ v:1,node:name,version:'fixture',platform:loop ? 'win32' : 'linux',
      concurrency:1,requiresApproval:loop,projects:[r.project],executors:[{ id:'codex' }],...caps }),
    round:async id => { const [code, data] = await call('round',null,{ id }); assert.equal(code,200,data.error); return data; },
  };
  if (name) {
    // 和登记接口用同一种令牌存储；只在测试 HOME 中写入。
    const platform = require('../platform/index.js'), nodes = path.join(r.dir,'nodes');
    platform.privateDir(nodes); platform.privateWrite(path.join(nodes,name + '.token'),crypto.randomBytes(32).toString('hex'));
  }
  r.cleanup.push(() => f._t.saveNow());
  return api;
}
function chain(r,a) {
  const tasks = [];
  for (const id of ['one','two','three']) {
    r.write('行.txt',id+'\n'); r.git('commit','-qam',id);
    const { spec, bytes, files } = r.record(id,[{ st:'M',path:'行.txt',add:1,del:1,bin:false }]);
    const j = a.add(id,{ parent:tasks.at(-1)?.id, commit:spec.commit, commitMsg:id, sha256:spec.sha256, appliedAt:tasks.length+1,files });
    put(path.join(r.dir,'flow',id+'.patch'),bytes);
    tasks.push(j);
  }
  return tasks;
}
test('B2/B5 VPS 三单链倒序、同目标成员、成员签名与整树预检', async t => {
  const r = fixture(t), a = control(t,r), [one,two,three] = chain(r,a);
  for (const [id,extra] of Object.entries({ other:{root:r.dir},remote:{node:'worker',project:'demo'},
    read:{mode:'read'},rejected:{status:'rejected'},batch:{status:'batched'},past:{reverted:{at:1}} })) a.add(id,{parent:one.id,...extra});
  const p = await a.round(two.id);
  assert.deepEqual(p.ids,['three','two','one']); assert.equal(p.roundHash,digest(p.ids.join(',')));
  assert.equal(p.members[0].files,1); assert.equal(p.members[0].del,1);
  const go = () => a.action(two.id,'revert-round',{sha256:p.roundHash});
  const sibling = a.add('sibling',{ parent:one.id,appliedAt:4 });
  assert.deepEqual((await a.round(two.id)).ids,['sibling','three','two','one']);
  assert.deepEqual(await go(),[409,{error:'这一轮有变化，请重新确认'}]); sibling.status = 'done';
  two.reverted = { at:4 };
  assert.deepEqual(await go(),[409,{error:'这一轮有变化，请重新确认'}]); delete two.reverted;
  const running = a.add('busy',{parent:two.id,status:'running'});
  assert.equal((await go())[0],409); assert.equal(r.git('rev-parse','HEAD'),three.commit);
  running.status = 'done';
  assert.equal((await a.action(two.id,'revert-round',{sha256:p.roundHash},false))[0],403);
  assert.equal((await a.action(two.id,'revert-round',{sha256:p.roundHash},true,'mcp'))[0],403);
  const [code,result] = await go(); assert.equal(code,200,result.error); assert.deepEqual(result,{done:p.ids,failed:null,left:[]});
  assert.equal(r.read('行.txt').toString(),'原文\n');
  const [,detail] = await a.call('job',null,{id:two.id}); assert.equal(detail.appliedAt,2);
  assert.equal(detail.reverted.commit,r.git('rev-parse','HEAD^')); assert.equal(detail.reverting,null);
});
test('B2 中间失败保留已撤单、剩余单原样；VPS 单撤支持未签名 MCP', async t => {
  const r = fixture(t), a = control(t,r), [one,two,three] = chain(r,a);
  const p = await a.round(one.id);
  const file = path.join(r.dir,'flow',two.id+'.patch'), original = fs.readFileSync(file);
  put(file,'changed');
  const [,result] = await a.action(one.id,'revert-round',{sha256:p.roundHash});
  assert.deepEqual(result.done,[three.id]); assert.equal(result.failed.id,two.id); assert.deepEqual(result.left,[one.id]);
  assert.equal(r.read('行.txt').toString(),'two\n'); assert.ok(!one.reverted && !two.reverted);
  put(file,original);
  // 审计 A1-10：没在控制台窗口批准合入过的单，Claude（MCP）撤不了；窗口批过且补丁指纹没变的才放行
  assert.equal((await a.action(two.id,'revert',{},false,'mcp'))[0],403);
  two.windowApproved = { at:1, sha256:'f'.repeat(64) };
  assert.equal((await a.action(two.id,'revert',{},false,'mcp'))[0],403);
  two.windowApproved = { at:1, sha256:two.appliedHash || two.sha256 };
  assert.equal((await a.action(two.id,'revert',{},false,'mcp'))[0],200);
});
test('B1/B3 节点签名、旧节点、离线、撤销中互斥和超时后的成功回执', async t => {
  const r = fixture(t), a = control(t,r,'worker'), [,,j] = chain(r,a);
  const fields = { sha256:j.sha256 };
  const go = () => a.action(j.id,'revert',fields);
  assert.equal((await a.action(j.id,'revert',fields,false))[0],403);
  assert.equal((await a.action(j.id,'revert',fields,true,'mcp'))[0],403);
  assert.match((await go())[1].error,/不在线/);
  await a.hello({});
  assert.match((await go())[1].error,/节点版本太旧/);
  assert.equal((await a.action(j.id,'revert-round',{sha256:(await a.round(j.id)).roundHash}))[0],409);
  const view = () => a.call('view',null,{id:j.id,scope:'work'});
  assert.match((await view())[1].error,/节点版本太旧/);
  await a.hello();
  assert.equal((await a.action(j.id,'revert',{sha256:'0'.repeat(64)}))[0],409);
  const deadlines = new Map(), realTimer = global.setTimeout;
  t.mock.method(global,'setTimeout',(fn,ms,...args) => {
    if (ms === 60000 || ms === 20000) deadlines.set(ms,fn);
    return realTimer(fn,ms,...args);
  });
  const seeing = view(); await tick();
  assert.equal((await a.poll()).viewChecks.length,1); deadlines.get(20000)();
  assert.deepEqual(await seeing,[504,{error:'节点查看差异超时'}]);
  const pending = go(); await tick();
  const { revertChecks:[req] } = await a.poll();
  assert.equal(req.job,j.id); assert.ok((await a.call('job',null,{id:j.id}))[1].reverting.at);
  for (const action of ['approve','rework','revert']) assert.deepEqual(await a.action(j.id,action,fields,action !== 'rework'),[409,{error:'正在撤销'}]);
  deadlines.get(60000)();
  assert.deepEqual(await pending,[504,{error:'节点撤销超时，请稍后在任务详情刷新'}]); assert.ok(j.reverting);
  const receipt = await r.undo(req); assert.equal(receipt.ok,true,receipt.error);
  await a.post('revert-check',receipt); await a.post('revert-check',receipt);
  assert.equal(j.reverted.commit,receipt.commit); assert.ok(!j.reverting);
  assert.equal(j.log.match(/撤销了这次改动/g).length,1);
});
for (const name of ['local-pc','worker']) test('B1–B3 窗口签名转发、节点 poll 真 Git 整链撤销和查看 ' + name, async t => {
  const loop = name === 'local-pc';
  const r = fixture(t), a = control(t,r,name), [,two] = chain(r,a);
  const config = require('../../local/node-config.js');
  config.save(r.dir,{ name,enabled:true,projects:[{...r.project,executors:['codex'],verify:[],copyIgnored:[]}],executors:Object.fromEntries(config.ids.map(id => [id,{bin:id === 'codex' ? process.execPath : ''}])),concurrency:1 });
  const requests = [];
  const worker = require('../../local/node-agent.js').agent({
    dir:r.dir,hostPlatform:loop ? 'win32' : 'linux',power:false,inspect:async () => ({ codex:{ installed:true,loggedIn:true } }),
    post:async (route,b) => {
      if (route === 'hello') assert.ok(b.revertCheck && b.viewCheck);
      const result = await a.post(route,b);
      if (route === 'poll') requests.push(...(result.revertChecks || []).map(c => c.job));
      return result;
    },
  });
  r.cleanup.push(() => worker.stop());
  const window = controller(r.dir,() => 0,(route,b) => a.call(route.slice(6),a.sign(b)),loop ? {loop:true} : null);
  await worker.step();
  assert.equal((await a.call('view',null,{id:two.id,scope:'commit',sha:'HEAD'}))[0],400);
  const viewing = a.call('view',null,{id:two.id,scope:'commit',sha:two.commit.slice(0,8)});
  await tick(); await worker.step(); const [code,view] = await viewing;
  assert.equal(code,200,view.error); assert.ok(view.patch.includes('+two')); assert.equal(view.fileList[0].path,'行.txt');
  const p = await a.round(two.id);
  const b = { id:two.id,action:'revert-round',sha256:p.roundHash };
  const pending = loop ? window.action(b) : a.call('window-action',a.sign(b),{},'client');
  for (const id of p.ids) { await tick(); await worker.step(); assert.equal(requests.at(-1),id); }
  assert.deepEqual(await pending,[200,{done:p.ids,failed:null,left:[]}]); assert.equal(r.read('行.txt').toString(),'原文\n');
});
test('B4 批注范围、多个 stale 原始下标、旧客户端和已合入文件复核', async t => {
  const r = fixture(t), a = control(t,r), j = a.add('review',{files:[{st:'M',path:'行.txt'}],sha256:'1'.repeat(64)});
  const note = {file:'行.txt',line:1,end:2,code:'甲\n乙',text:'调整'};
  const send = notes => a.action(j.id,'rework',{notes},false);
  for (const end of [0,53,1.5]) assert.equal((await send([{...note,end}]))[0],400);
  r.write('行.txt','甲\r\n乙\r\n');
  assert.deepEqual(await send([{...note,sha256:'old'},note,{...note,code:'错行'}]),[409,{error:'差异已更新，请重新选行',stale:[0,2]}]);
  assert.equal(a.list.length,1);
  // 后续派单交给已登记的节点，使新单在 poll 前稳定停留，不启动本地执行者。
  const remote = control(t,r,'worker'); await remote.hello({sandboxed:'bwrap'});
  const old = remote.add('previous',{files:j.files,sha256:j.sha256,status:'applied'});
  const long = '意'.repeat(1250); const [,child] = await remote.action(old.id,'rework',{notes:[{...note,code:long}]},false);
  assert.ok(child.id,child.error);
  const [,detail] = await remote.call('job',null,{id:child.id});
  assert.ok(detail.prompt.includes('行.txt:1-2')); assert.ok(detail.prompt.includes(long.slice(0,1200))); assert.ok(!detail.prompt.includes(long.slice(0,1201)));
});
test('B3 从 HTTP 入口核对本单、工作区中文重命名、二进制统计和名单上限', async t => {
  const r = fixture(t), a = control(t,r), [j] = chain(r,a);
  const view = fields => a.call('view',null,{id:j.id,...fields});
  const [,job] = await a.call('job',null,{id:j.id});
  for (const fields of [{},{scope:'job'}]) {
    const [code,v] = await view(fields); assert.equal(code,200);
    assert.deepEqual([v.patch,v.fileList,v.sha256,v.previewCut],[job.patch,job.fileList,job.sha256,job.previewCut]);
  }
  r.git('mv','行.txt','新 文件');
  r.write('other',Buffer.from([0,128,127]));
  for (let i = 0; i < 205; i++) r.write('未跟踪-'+i,'untracked-private-bytes');
  const [,work] = await view({scope:'work'});
  assert.equal(work.untracked.length,200); assert.ok(!JSON.stringify(work).includes('untracked-private-bytes'));
  assert.deepEqual(work.fileList.find(f => f.st === 'R'),{st:'R',from:'行.txt',path:'新 文件',add:0,del:0,bin:false});
  assert.equal(work.fileList.find(f => f.path === 'other').bin,true);
  assert.equal(work.sha256,digest(work.patch));
  r.write('other',Buffer.from('\0fixture' + '@' + 'example.invalid'));
  assert.deepEqual(await view({scope:'work'}),[400,{error:'项目差异含私密字段'}]);
  j.root = r.dir; assert.equal((await view({scope:'work'}))[0],400);
});
test('B4 已合入 VPS 单兼容无指纹单行、多行 CRLF 和删除行，文件变动时整批拒绝', async t => {
  const r = fixture(t), a = control(t,r,'worker'); await a.hello({ sandboxed:'bwrap' });
  const j = a.add('local',{node:'vps',cwd:r.root, files:[{ path:'行.txt' }],sha256:'1'.repeat(64)});
  const old = { file:'行.txt',line:1,code:'甲',text:'意见' };
  const range = { ...old,end:2,code:'甲\n（删掉的行）旧内容\n乙',sha256:j.sha256 };
  const removed = { ...old,line:16,code:'（删掉的行）旧行' };
  const send = () => a.action(j.id,'rework',{node:'worker',project:'demo',notes:[old,range,removed]},false);
  r.write('行.txt','手改\n乙\n');
  assert.deepEqual(await send(),[409,{error:'差异已更新，请重新选行',stale:[0,1]}]); assert.equal(a.list.length,1);
  r.write('行.txt','甲\r\n乙\r\n');
  const [code,child] = await send(); assert.equal(code,200,child.error);
  assert.equal(child.parent,j.id);
});
test('B1 VPS 未提交单无签名撤回工作区，保留其他暂存内容', async t => {
  const r = fixture(t), a = control(t,r);
  r.write('行.txt','本单\n');
  const bytes = execFileSync('git',['diff','--binary'],{cwd:r.root,stdio:['ignore','pipe','pipe']});
  const j = a.add('uncommitted',{sha256:digest(bytes),files:[{st:'M',path:'行.txt'}]});
  put(path.join(r.dir,'flow',j.id+'.patch'),bytes);
  r.write('other','保留暂存\n'); r.git('add','other');
  const head = r.git('rev-parse','HEAD'), tree = r.git('write-tree');
  const [code, result] = await a.action(j.id,'revert',{},false);
  assert.equal(code,200,result.error); assert.ok(result.how.includes('已撤回本单补丁'));
  assert.equal(r.read('行.txt').toString(),'原文\n'); assert.equal(r.git('rev-parse','HEAD'),head); assert.equal(r.git('write-tree'),tree);
});

test('② 按文件撤销：只撤指定文件、回执记已撤文件、再整单撤只撤剩下的、同一组重送幂等、不在本单的拒', async t => {
  const r = fixture(t, { a: 'a0\n', b: 'b0\n', c: 'c0\n' });
  r.write('a', 'a1\n'); r.write('b', 'b1\n'); r.write('c', 'c1\n');
  r.git('commit', '-qam', '本单');
  const { spec, file } = r.record('pf', [{ path: 'a' }, { path: 'b' }, { path: 'c' }]);
  const one = await r.undo({ ...spec, files: ['b'] });
  assert.equal(one.ok, true, one.error);
  assert.deepEqual([one.files, one.all], [['b'], false]);
  assert.deepEqual(['a', 'b', 'c'].map(p => r.read(p).toString()), ['a1\n', 'b0\n', 'c1\n']);
  assert.equal(r.git('diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD'), 'b');
  let rec = JSON.parse(fs.readFileSync(file));
  assert.deepEqual(rec.revertedFiles, ['b']);
  assert.equal(rec.revertCommit, undefined);
  assert.deepEqual(await r.undo({ ...spec, files: ['b'] }), { id: spec.id, ok: false, error: '这些文件已经撤销过了' });
  assert.match((await r.undo({ ...spec, files: ['zzz'] })).error, /不在本单提交里/);
  r.write('a', '本机改过\n');
  assert.match((await r.undo({ ...spec, files: ['a'] })).error, /没提交的改动/);
  r.git('checkout', '--', 'a');
  // 整单撤销：只动剩下的 a、c，撤完记成整单撤销
  const rest = await r.undo(spec);
  assert.equal(rest.ok, true, rest.error);
  assert.deepEqual([rest.files, rest.all], [['a', 'c'], true]);
  assert.deepEqual(['a', 'b', 'c'].map(p => r.read(p).toString()), ['a0\n', 'b0\n', 'c0\n']);
  rec = JSON.parse(fs.readFileSync(file));
  assert.equal(rec.revertCommit, rest.commit);
  assert.deepEqual(rec.fileReverts.map(x => x.files), [['b'], ['a', 'c']]);
  const again = await r.undo(spec);
  assert.equal(again.commit, rest.commit);
  assert.equal(r.git('rev-list', '--count', 'HEAD'), '4');
});

// ② 本机控制面：已提交的单按文件撤（含改名），再整单撤只撤剩下的
test('② 本机已提交单按文件撤销：只撤这几个、改名两头一起撤、再整单撤剩下的', async t => {
  const r = fixture(t, { a: 'a0\n', b: 'b0\n', c: 'c0\n', d: 'd0\n', other: 'base\n' });
  const a = control(t, r);
  r.write('a', 'a1\n'); r.write('b', 'b1\n'); r.write('c', 'c1\n'); r.git('mv', 'd', 'e');
  r.git('commit', '-qam', '本单');
  const commit = r.git('rev-parse', 'HEAD');
  const bytes = execFileSync('git', ['diff', '--binary', '-M', commit + '^', commit], { cwd: r.root, stdio: ['ignore', 'pipe', 'pipe'] });
  const files = [{ st: 'M', path: 'a' }, { st: 'M', path: 'b' }, { st: 'M', path: 'c' }, { st: 'R', from: 'd', path: 'e' }];
  const j = a.add('pc', { commit, commitMsg: '本单', sha256: digest(bytes), files });
  put(path.join(r.dir, 'flow', j.id + '.patch'), bytes);
  r.write('other', '保留暂存\n'); r.git('add', 'other');
  const go = (fields) => a.action(j.id, 'revert', fields, false);
  const text = (p) => fs.existsSync(path.join(r.root, p)) ? r.read(p).toString() : null;

  let [code, res] = await go({ files: ['b'] });
  assert.equal(code, 200, res.error); assert.match(res.how, /^1 个文件：新建了撤销提交/);
  assert.deepEqual(['a', 'b', 'c', 'd', 'e'].map(text), ['a1\n', 'b0\n', 'c1\n', null, 'd0\n']);
  assert.equal(r.git('diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD'), 'b');
  assert.match(r.git('log', '-1', '--format=%B'), /部分文件[\s\S]*\nb$/);
  assert.deepEqual(res.revertedFiles, ['b']); assert.equal(res.reverted, null); assert.ok(!j.reverted);
  const [, detail] = await a.call('job', null, { id: j.id });
  assert.deepEqual([detail.revertedFiles, detail.revertFile], [['b'], true]);

  [code, res] = await go({ files: ['e'] });
  assert.equal(code, 200, res.error);
  assert.deepEqual(['d', 'e'].map(text), ['d0\n', null]);
  assert.deepEqual(j.revertedFiles, ['b', 'e']); assert.equal(j.fileReverts.length, 2);

  for (const [files, why] of [[['b'], /已经撤销过了/], [['zzz'], /不在本单里/], ['b', /无效/]]) {
    [code, res] = await go({ files }); assert.notEqual(code, 200); assert.match(res.error, why);
  }
  // 整单撤销：只撤剩下的 a、c，撤完才算整单撤销
  [code, res] = await go({});
  assert.equal(code, 200, res.error);
  assert.deepEqual(['a', 'b', 'c', 'd', 'e'].map(text), ['a0\n', 'b0\n', 'c0\n', 'd0\n', null]);
  assert.deepEqual(r.git('diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD').split('\n'), ['a', 'c']);
  assert.equal(j.reverted.commit, r.git('rev-parse', 'HEAD')); assert.equal(j.revertCommit, j.reverted.commit);
  assert.deepEqual(j.revertedFiles, ['b', 'e', 'a', 'c']);
  assert.equal(r.git('show', ':other'), '保留暂存');
  assert.match(j.log, /撤销了 b：/); assert.equal(j.log.match(/撤销了这次改动/g).length, 1);
  assert.match((await go({ files: ['a'] }))[1].error, /已经撤销过了/);
  assert.equal(r.git('rev-list', '--count', 'HEAD'), '5');
  // 隐藏引用：按文件的两次和整单那次各一条，清理时都认得是本单的
  assert.equal(r.git('for-each-ref', '--format=%(refname)', 'refs/vpsc/').split('\n').filter(x => x.includes('/pc-undo')).length, 3);
});

test('② 本机未提交单按文件撤销：只退这个文件、不动 HEAD 和其他暂存、再整单撤剩下的、不能再整单提交', async t => {
  const r = fixture(t, { a: 'a0\n', b: 'b0\n', c: 'c0\n', other: 'base\n' });
  const a = control(t, r);
  r.write('a', 'a1\n'); r.write('b', 'b1\n'); r.write('c', 'c1\n');
  const bytes = execFileSync('git', ['diff', '--binary'], { cwd: r.root, stdio: ['ignore', 'pipe', 'pipe'] });
  const j = a.add('pw', { sha256: digest(bytes), files: [{ st: 'M', path: 'a' }, { st: 'M', path: 'b' }, { st: 'M', path: 'c' }] });
  put(path.join(r.dir, 'flow', j.id + '.patch'), bytes);
  r.write('other', '保留暂存\n'); r.git('add', 'other');
  const head = r.git('rev-parse', 'HEAD');
  const go = (fields) => a.action(j.id, 'revert', fields, false);

  let [code, res] = await go({ files: ['a'] });
  assert.equal(code, 200, res.error); assert.equal(res.how, '1 个文件已撤回本单补丁');
  assert.deepEqual(['a', 'b', 'c'].map(p => r.read(p).toString()), ['a0\n', 'b1\n', 'c1\n']);
  assert.equal(r.git('rev-parse', 'HEAD'), head); assert.equal(r.git('show', ':other'), '保留暂存');
  assert.deepEqual(j.revertedFiles, ['a']); assert.ok(!j.reverted);
  assert.match((await a.action(j.id, 'commit', { msg: '提交' }, false))[1].error, /按文件撤销过一部分/);

  [code, res] = await go({});
  assert.equal(code, 200, res.error); assert.equal(res.how, '2 个文件已撤回本单补丁');
  assert.deepEqual(['a', 'b', 'c'].map(p => r.read(p).toString()), ['a0\n', 'b0\n', 'c0\n']);
  assert.equal(r.git('rev-parse', 'HEAD'), head); assert.equal(r.git('show', ':other'), '保留暂存');
  assert.equal(j.reverted.how, '2 个文件已撤回本单补丁'); assert.deepEqual(j.revertedFiles, ['a', 'b', 'c']);
});

test('② 节点单按文件撤销：旧节点拒、请求带 files、回执记已撤文件、整单撤剩下的才算撤销', async t => {
  const r = fixture(t, { a: 'a0\n', b: 'b0\n', c: 'c0\n' });
  const a = control(t, r, 'worker');
  r.write('a', 'a1\n'); r.write('b', 'b1\n'); r.write('c', 'c1\n'); r.git('commit', '-qam', '本单');
  const files = [{ st: 'M', path: 'a' }, { st: 'M', path: 'b' }, { st: 'M', path: 'c' }];
  const { spec } = r.record('nf', files);
  const j = a.add('nf', { commit: spec.commit, commitMsg: '本单', sha256: spec.sha256, files });
  const go = (fields) => a.action(j.id, 'revert', { sha256: j.sha256, ...fields });
  await a.hello();
  assert.equal((await a.call('job', null, { id: j.id }))[1].revertFile, undefined);
  assert.deepEqual(await go({ files: ['b'] }), [409, { error: '节点版本太旧，请更新后再按文件撤销' }]);
  assert.ok(!j.reverting);
  await a.hello({ viewCheck: true, revertCheck: true, jobRevertFile: true });
  assert.equal((await a.call('job', null, { id: j.id }))[1].revertFile, true);

  let pending = go({ files: ['b'] }); await tick();
  let { revertChecks: [req] } = await a.poll();
  assert.deepEqual(req.files, ['b']); assert.match(req.msg, /部分文件/);
  let receipt = await r.undo(req);
  assert.deepEqual([receipt.ok, receipt.files, receipt.all], [true, ['b'], false], receipt.error);
  await a.post('revert-check', receipt);
  let [code, res] = await pending;
  assert.equal(code, 200, res.error); assert.match(res.how, /^1 个文件：新建了撤销提交/);
  assert.deepEqual(j.revertedFiles, ['b']); assert.ok(!j.reverted && !j.reverting);
  assert.deepEqual(j.fileReverts.map(x => [x.files, x.commit]), [[['b'], receipt.commit]]);
  assert.match(j.log, /撤销了 b：/);
  await a.post('revert-check', { ...receipt, id: 'x' }); // 对不上请求的回执不动单子
  assert.deepEqual(j.revertedFiles, ['b']); assert.equal(j.fileReverts.length, 1);

  pending = go({}); await tick();
  ({ revertChecks: [req] } = await a.poll());
  assert.equal(req.files, undefined);
  receipt = await r.undo(req);
  assert.deepEqual([receipt.files, receipt.all], [['a', 'c'], true]);
  await a.post('revert-check', receipt);
  [code, res] = await pending;
  assert.equal(code, 200, res.error);
  assert.equal(j.reverted.commit, receipt.commit); assert.deepEqual(j.revertedFiles, ['b', 'a', 'c']);
  assert.deepEqual(['a', 'b', 'c'].map(p => r.read(p).toString()), ['a0\n', 'b0\n', 'c0\n']);
  assert.equal(j.log.match(/撤销了这次改动/g).length, 1);
  // 格式不对的回执拒收
  const k = a.add('nf2', { commit: spec.commit, commitMsg: '本单', sha256: spec.sha256, files });
  k.reverting = { at: 1 }; k.revertRequest = { request: { id: 'bad' }, who: '你' };
  await assert.rejects(a.post('revert-check', { id: 'bad', ok: true, commit: receipt.commit, files: 'a', all: true }), /回执格式无效/);
});
