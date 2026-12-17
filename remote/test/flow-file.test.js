'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { setImmediate: tick } = require('node:timers/promises');
const preview = require('../flow-file.js'), flow = require('../flow.js');
const { fileCheck } = require('../../local/node-agent.js');
const { remember } = require('../../local/node-apply.js');
const { gitRepo } = require('./helpers/git-fixture.js');
const platform = require('../platform/index.js');
const sum = b => crypto.createHash('sha256').update(b).digest('hex');
const png = Buffer.from('89504e470d0a1a0a010203', 'hex');

function fixture(t, node = 'vps') {
  const loop = node === 'local-pc';
  const baseDir = fs.realpathSync(fs.mkdtempSync(path.join(process.platform === 'win32' ? os.homedir() : os.tmpdir(), 'preview-')));
  const root = path.join(baseDir, 'project'), wt = path.join(baseDir, 'work'), dir = path.join(baseDir, 'control');
  const files = { '文 件.md':'原文\r\n二\r\n', 'gone':'删除', 'image.png':Buffer.from([0,1,2]), 'nested/a':'原版' };
  gitRepo(root, files, { localAuthor: true, autocrlf: false });
  fs.mkdirSync(wt);
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: ['ignore','pipe','pipe'] });
  const head = git('rev-parse','HEAD').toString().trim();
  const f = flow({ HOME:baseDir, CONF_DIR:dir, localControl:loop, edition:loop ? 'loop' : 'personal' }, { noTimers:true, offlineExecutors:true });
  const project = { id:'demo', label:'项目', path:root };
  const token = crypto.randomBytes(32).toString('hex');
  platform.privateDir(path.join(dir,'nodes')); platform.privateWrite(path.join(dir,'nodes',node === 'vps' ? 'worker.token' : node + '.token'),token);
  const j = { id:'preview', node, project:'demo', nodeAttempt:1, title:'预览', prompt:'任务', mode:'write', status:'running', files:[],
    root, wt, base:head, executor:'codex', cwd:root, createdAt:1, log:'', from:'page' };
  f._t.jobs().push(j);
  const req = (name, since) => f.handle('/flow/file', 'GET', new URLSearchParams({ id:j.id, path:name, ...(since && { since }) }), () => ({}), 'console');
  const post = (route,b,who=node) => f.nodes.handle(who,'/node/' + route,b);
  const hello = () => post('hello',{ v:1, node, platform:loop ? 'win32':'linux', version:'fixture', concurrency:1, fileCheck:true,
    requiresApproval:loop, projects:[project], executors:[{ id:'codex' }] });
  const poll = () => post('poll',{ v:1,running:preview.live(j) ? [{ id:j.id,attempt:1 }]:[] });
  const active = new Map([[j.id, { project, key:{attempt:1}, preview:{ work:wt, files:() => j.files, sensitive:() => false } }]]);
  async function roundtrip(name, since, change) {
    const result = req(name,since);
    let check;
    for (let n = 0; n < 100 && !check; n++) { await tick(); check = (await poll()).fileChecks?.[0]; }
    assert.ok(check);
    const reply = await fileCheck(dir,{ projects:[project] },change ? change(check) : check,active,text => text.includes(token));
    await post('file-check',{id:check.id,...reply});
    return result;
  }
  function patch() {
    git('mv','文 件.md','新 名.md');
    fs.writeFileSync(path.join(root,'image.png'),png);
    fs.writeFileSync(path.join(root,'nested','a'),'修改');
    fs.writeFileSync(path.join(root,'new.md'),'新增');
    git('rm','-q','gone'); git('add','-A');
    const bytes = git('diff','--cached','--binary','-M');
    j.status = 'awaiting'; j.sha256 = sum(bytes);
    j.files = [{st:'R', from:'文 件.md',path:'新 名.md'},{st:'A',path:'new.md'},{st:'D',path:'gone'},
      {st:'M',path:'image.png',bin:true},{st:'M',path:'nested/a'}];
    fs.writeFileSync(path.join(dir,'flow',j.id + '.patch'),bytes);
    return bytes;
  }
  t.after(() => { f._t.saveNow(); fs.rmSync(baseDir,{recursive:true,force:true,maxRetries:3}); });
  return { root, wt, dir, baseDir, project, f, j, head, git, req, post, poll, hello, active, roundtrip, patch, token };
}
async function ok(promise) {
  const [status,result] = await promise;
  assert.equal(status,200,result.error);
  return result;
}

test('C9 纯补丁函数保留两端换行、CRLF、多块，拒绝上下文和块长错误', () => {
  const base = '一\r\n保留\r\n三\r\n尾';
  const block = '@@ -1 +1 @@\n-一\r\n+甲\r\n@@ -3,2 +3,3 @@\n 三\r\n-尾\n\\ No newline at end of file\n+末\r\n+新尾\n\\ No newline at end of file\n';
  assert.equal(preview.applyHunks(base,block),'甲\r\n保留\r\n三\r\n末\r\n新尾');
  assert.equal(preview.applyHunks('行\n','@@ -0,0 +1 @@\n+开头\n'),'开头\n行\n');
  assert.throws(() => preview.applyHunks(base,block.replace('-尾','-别的')), { status:409 });
  assert.throws(() => preview.applyHunks(base,block.replace('+3,3','+3,2')), /块行数/);
  assert.throws(() => preview.applyHunks(base,block.replace('-3,2','-9,2')), /越界/);
  const rename = 'diff --git a/old b/new\nsimilarity index 100%\nrename from old\nrename to new\n';
  assert.equal(preview.applyHunks('原文',preview.patchBlock(Buffer.from(rename),{from:'old',path:'new'})),'原文');
});
test('C9 VPS live、since、文件名边界、软链接、删除、私密与写入竞争', async t => {
  const a = fixture(t);
  const put = (name,data) => {
    fs.writeFileSync(path.join(a.wt,name),data);
    a.j.files = [{st:'M',path:name}];
  };
  put('报告.md','第一版'); fs.writeFileSync(path.join(a.root,'报告.md'),'真目录');
  const r = await ok(a.req('报告.md'));
  assert.deepEqual(r, { path:'报告.md', source:'live', size:9, sha256:sum('第一版'), mime:'text/markdown', kind:'text', text:'第一版', at:r.at });
  assert.ok(Number.isSafeInteger(r.at));
  assert.deepEqual(await ok(a.req('报告.md',r.sha256)), { path:r.path, sha256:r.sha256, same:true });
  put('报告.md','第二版'); assert.equal((await ok(a.req('报告.md',r.sha256))).text,'第二版');
  for (const name of ['../x','a/../x','/etc/file','C:\\test','a\\..\\x','a/.git/config']) {
    a.j.files = [{st:'M',path:name}]; assert.equal((await a.req(name))[0],400);
  }
  assert.equal((await a.req('未登记'))[0],404);
  fs.symlinkSync(a.root,path.join(a.wt,'link'),'junction');
  a.j.files = [{path:'link/报告.md'}]; assert.equal((await a.req('link/报告.md'))[0],403);
  for (const text of ['password = "private-example"',a.token]) {
    put('报告.md',text);
    assert.deepEqual(await a.req('报告.md',sum(text)),[403,{error:'文件含私密字段，不预览'}]);
  }
  put('报告.md',Buffer.from([0xe4,0xb8])); assert.deepEqual(await a.req('报告.md'),[409,{error:'正在写入'}]);
  put('报告.md','写入中');
  const original = fs.createReadStream;
  t.mock.method(fs,'createReadStream',function(file,options) {
    const stream = original.call(fs,file,options);
    if (file === path.join(a.wt,'报告.md')) stream.once('data',() => fs.appendFileSync(file,'续'));
    return stream;
  });
  assert.deepEqual(await a.req('报告.md'),[409,{error:'正在写入'}]);
  a.j.files = [{st:'D',path:'报告.md'}]; assert.equal((await a.req('报告.md'))[0],404);
});
test('C9 图片魔数、扩展名、SVG、二进制及两种大小上限', async t => {
  const a = fixture(t);
  const cases = [['a.png',png,'image','image/png'],['a.jpeg',Buffer.from('ffd8ff00','hex'),'image','image/jpeg'],
    ['a.gif',Buffer.from('GIF89a'),'image','image/gif'],['a.webp',Buffer.from('RIFF0000WEBP'),'image','image/webp'],
    ['a.jpg',png,'binary'],['a.png',Buffer.from('plain'),'binary'],['a.txt',png,'binary'],
    ['a.bin',Buffer.from([0,1]),'binary'],['a.svg',Buffer.from('<svg/>'),'text','image/svg+xml'],
    ['a.htm',Buffer.from('<p/>'),'text','text/html']];
  for (const [name,b,kind,mime] of cases) {
    fs.writeFileSync(path.join(a.wt,name),b); a.j.files = [{path:name}];
    const r = await ok(a.req(name)); assert.equal(r.kind,kind); assert.equal(r.mime,mime || 'application/octet-stream');
    assert.equal(r.base64,kind === 'image' ? b.toString('base64') : undefined);
    assert.equal(r.text,kind === 'text' ? b.toString() : undefined);
    assert.equal(r.sha256,sum(b)); assert.equal(r.size,b.length);
  }
  for (const [name,size] of [['a.md',1<<20],['a.png',5<<20]]) {
    const b = Buffer.alloc(size,65); if (name.endsWith('png')) png.copy(b);
    const file = path.join(a.wt,name); fs.writeFileSync(file,b); a.j.files = [{path:name}];
    assert.equal((await ok(a.req(name))).size,size);
    fs.appendFileSync(file,'x'); assert.deepEqual(await a.req(name),[413,{error:'文件太大，不预览'}]);
  }
});
test('C9 patch 用封存的临时基线还原新建、修改、中文改名及二进制，删除 404，失败整块 409', async t => {
  const a = fixture(t), bytes = a.patch(), archive = path.join(a.dir,'flow',a.j.id + '.preview');
  await preview.archiveBase(archive,path.join(a.root,'.git'),a.head,a.git('write-tree').toString().trim(),a.j.files);
  // 真实项目可以在交单后改动，甚至根本没有副本基线的 Git 对象。
  a.j.root = a.wt;
  for (const [name,text] of [['新 名.md','原文\r\n二\r\n'],['new.md','新增'],['nested/a','修改']]) {
    const r = await ok(a.req(name)); assert.equal(r.text,text); assert.equal(r.source,'patch');
  }
  const image = await ok(a.req('image.png')); assert.deepEqual(Buffer.from(image.base64,'base64'),png);
  assert.equal((await a.req('gone'))[0],404);
  const broken = Buffer.from(bytes.toString().replace('-原版','-不是基线'));
  fs.writeFileSync(path.join(a.dir,'flow',a.j.id + '.patch'),broken); a.j.sha256 = sum(broken);
  const [code,error] = await a.req('nested/a'); assert.equal(code,409); assert.match(error.error,/基线/); assert.equal(error.text,undefined);
  fs.rmSync(archive,{recursive:true}); const bin = await ok(a.req('image.png')); assert.equal(bin.kind,'binary'); assert.equal(bin.base64,undefined);
});
test('C9 disk 固定合入提交，缺提交号明示 drift，已删文件 404', async t => {
  const a = fixture(t); a.j.status = 'applied'; a.j.commit = a.head; a.j.files = [{path:'nested/a'},{path:'missing'}];
  fs.writeFileSync(path.join(a.root,'nested','a'),'事后编辑');
  const fixed = await ok(a.req('nested/a')); assert.equal(fixed.source,'disk'); assert.equal(fixed.text,'原版'); assert.equal(fixed.drift,undefined);
  assert.equal((await a.req('missing'))[0],404);
  delete a.j.commit;
  const current = await ok(a.req('nested/a')); assert.equal(current.text,'事后编辑'); assert.equal(current.drift,true);
  assert.deepEqual(await ok(a.req('nested/a',current.sha256)),{path:'nested/a',same:true,sha256:current.sha256});
});

for (const node of ['worker','local-pc']) test('C9 ' + node + ' 节点三来源往返，节点独立核对登记、单次副本、私密和路径', async t => {
  const a = fixture(t,node); await a.hello();
  a.j.files = [{path:'nested/a',st:'M'}]; fs.mkdirSync(path.join(a.wt,'nested')); fs.writeFileSync(path.join(a.wt,'nested','a'),'副本');
  assert.equal((await ok(a.roundtrip('nested/a'))).text,'副本');
  assert.deepEqual(await ok(a.roundtrip('nested/a',sum('副本'))),{path:'nested/a',sha256:sum('副本'),same:true});
  assert.equal((await a.roundtrip('nested/a',null,c => ({...c, projectPath:a.wt})))[0],403);
  assert.equal((await a.roundtrip('nested/a',null,c => ({...c, attempt:2})))[0],409);
  fs.writeFileSync(path.join(a.wt,'nested','a'),a.token); assert.equal((await a.roundtrip('nested/a'))[0],403);
  fs.symlinkSync(a.root,path.join(a.wt,'escape'),'junction'); a.j.files = [{path:'escape/gone'}]; assert.equal((await a.roundtrip('escape/gone'))[0],403);
  const bytes = a.patch();
  remember(a.dir,{id:a.j.id,attempt:1},a.project,{files:a.j.files,sha256:sum(bytes),base:a.head});
  assert.equal((await ok(a.roundtrip('新 名.md'))).text,'原文\r\n二\r\n');
  assert.equal((await ok(a.roundtrip('new.md'))).source,'patch');
  a.j.status = 'applied';
  assert.equal((await ok(a.roundtrip('nested/a'))).drift,true);
  const file = require('../../local/node-apply.js').recordFile(a.dir,{id:a.j.id,attempt:1});
  const rec = JSON.parse(fs.readFileSync(file)); rec.commit = a.j.commit = a.head;
  fs.writeFileSync(file,JSON.stringify(rec));
  assert.equal((await ok(a.roundtrip('nested/a'))).text,'原版');
  assert.equal((await a.roundtrip('nested/a',null,c => ({...c,path:'other',entry:{path:'other'}})))[0],403);
});
test('C9 节点超时 504，错节点和迟到的回执不能串单', async t => {
  const a = fixture(t,'worker'); await a.hello(); a.j.files = [{path:'test.md'}];
  let timeout;
  const real = setTimeout;
  t.mock.method(global,'setTimeout',(fn,ms,...args) => {
    if (ms === 20000) timeout = fn;
    return real(fn,ms,...args);
  });
  const result = a.req('test.md'); const check = (await a.poll()).fileChecks[0];
  await a.post('file-check',{id:check.id,ok:false,status:403,error:'错节点'},'another').catch(() => {});
  timeout(); assert.equal((await result)[0],504);
  assert.equal((await a.poll()).fileChecks,undefined);
  assert.deepEqual(await a.post('file-check',{id:check.id,ok:false}),{ok:true});
});
test('C9 节点实际工作副本按实时差异授权，清理之后仍能预览派单前未提交的基线', async t => {
  const a = require('./helpers/home-node.js').fixture(t);
  const spec = { ...a.spec, verify:'', retries:0 };
  const name = '未跟踪', key = {id:spec.id,attempt:spec.attempt};
  const privateValue = 'fixture-opaque-value';
  const protectedName = 'private.md';
  fs.writeFileSync(path.join(a.root,protectedName),privateValue + '\n' + '原行\n'.repeat(20));
  const active = new Map(), options = { project:a.project.id, projectPath:a.root, job:spec.id, attempt:spec.attempt };
  const read = fields => fileCheck(a.dir,a.config,{...options,...fields},active,() => false);
  let live, visible;
  const result = await require('../../local/node-work.js').runJob({ ...a, spec, proxySource:{}, privateText:text => text.includes(privateValue),
    onPreview:preview => active.set(spec.id,{project:a.project,key,preview}),
    execute: async ({cwd, state}) => {
      fs.writeFileSync(path.join(cwd,name),'新版本\n');
      fs.appendFileSync(path.join(cwd,protectedName),'末尾变更\n');
      visible = await read({source:'live',list:true});
      live = await read({source:'live',path:name});
      state.answer = '完成';
    } });
  assert.equal(result.status,'ok',result.error);
  assert.ok(visible.files.some(f => f.path === name)); assert.equal(live.file.text,'新版本\n');
  assert.equal(fs.existsSync(active.get(spec.id).preview.work),false);
  remember(a.dir,spec,a.project,result); active.clear();
  fs.writeFileSync(path.join(a.root,name),'交单后的外部改动');
  const reply = await read({source:'patch', path:name, hash:result.sha256, entry:result.files.find(f => f.path === name), patch:result.patch});
  assert.equal(reply.ok,true,reply.error); assert.equal(reply.file.text,'新版本\n');
  const blocked = await read({source:'patch', path:protectedName, hash:result.sha256, entry:result.files.find(f => f.path === protectedName), patch:result.patch});
  assert.equal(blocked.status,403); assert.equal(blocked.file,undefined);
});
test('C9 二进制 delta 后像缺失仍能给出真实大小', async t => {
  const a = fixture(t), before = crypto.randomBytes(8192), after = Buffer.concat([before, png]);
  const file = path.join(a.root,'delta.bin');
  fs.writeFileSync(file,before); a.git('add','delta.bin'); a.git('commit','-qm','原二进制');
  fs.writeFileSync(file,after);
  const patch = a.git('diff','--binary'), entry = {path:'delta.bin',st:'M',bin:true};
  const block = preview.patchBlock(patch,entry);
  assert.match(block,/GIT binary patch\ndelta /);
  const r = await preview.read({source:'patch',path:entry.path,entry},{root:a.wt,block});
  assert.equal(r.kind,'binary'); assert.equal(r.size,after.length); assert.equal(r.sha256,null);
});
