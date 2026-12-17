'use strict';
// 回环主页「添加本地项目」：窗口里弹系统选文件夹（pick-dir），服务端只追加一项（add-project），校验和整份保存同一套
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const { execFileSync } = require('child_process');
const settings = require('../../local/node-config.js');
const { controller, pickDir, pickTitle } = require('../../local/node-console.js');
const { fixture } = require('./helpers/home-node.js');

function repo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const git = (...args) => execFileSync('git', ['-c', 'user.name=测试', '-c', 'user.email=t@example.invalid', ...args], { cwd: dir, stdio: 'ignore' });
  git('init', '-q'); fs.writeFileSync(path.join(dir, 'a.txt'), 'x'); git('add', '-A'); git('commit', '-q', '-m', '基线');
  return fs.realpathSync.native(dir);
}
const ui = (a) => controller(a.dir, () => 17690, async () => { throw Error('不该走控制面'); }, { loop: true });

test('添加本地项目：只追加一项，编号取文件夹名、撞名加后缀、中文名叫 proj，默认允许全部执行者', async (t) => {
  const a = fixture(t), c = ui(a);
  const one = repo(path.join(a.temp, 'my-app'));
  const r = await c.action({ action: 'add-project', path: one });
  assert.equal(r.added, 'my-app'); assert.equal(r.existed, false);
  const saved = settings.read(a.dir);
  assert.deepEqual(saved.projects.map((p) => p.id), ['demo', 'my-app'], '原有项目不动');
  const p = saved.projects[1];
  assert.equal(p.label, 'my-app'); assert.equal(p.path, one); assert.deepEqual(p.executors, settings.ids);
  assert.deepEqual([p.verify, p.copyIgnored, p.copyUntracked, p.copyDeps], [[], [], true, 'auto']);
  assert.equal(saved.projects[0].verify[0], 'node check.js', '别的项目的设置原样保留');
  // 另一个同名文件夹：加后缀；中文名：proj；可带显示名
  const two = repo(path.join(a.temp, 'other', 'my-app'));
  assert.equal((await c.action({ action: 'add-project', path: two })).added, 'my-app-2');
  const cn = repo(path.join(a.temp, '新项目'));
  const r3 = await c.action({ action: 'add-project', path: '"' + cn + '"', label: '  我的项目  ' });
  assert.equal(r3.added, 'proj', '路径两头的引号去掉');
  assert.equal(settings.read(a.dir).projects.find((x) => x.id === 'proj').label, '我的项目');
});

test('添加本地项目：同一个文件夹再加一次只认回原项目，不重复', async (t) => {
  const a = fixture(t), c = ui(a);
  const r = await c.action({ action: 'add-project', path: a.root });
  assert.deepEqual([r.added, r.existed], ['demo', true]);
  assert.equal(settings.read(a.dir).projects.length, 1);
});

test('添加本地项目：不是 git 仓库也收（第一次派任务时再自动建快照），文件夹本身不动；仓库里面的子文件夹要选最外层', async (t) => {
  const a = fixture(t), c = ui(a);
  const plain = path.join(a.temp, '普通文件夹'); fs.mkdirSync(plain); fs.writeFileSync(path.join(plain, 'a.txt'), 'x');
  const r = await c.action({ action: 'add-project', path: plain });
  assert.equal(r.existed, false);
  assert.equal(settings.read(a.dir).projects.find((p) => p.id === r.added).path, fs.realpathSync.native(plain));
  assert.ok(!fs.existsSync(path.join(plain, '.git')), '加的时候不 git init');
  const sub = path.join(a.root, 'src'); fs.mkdirSync(sub);
  await assert.rejects(c.action({ action: 'add-project', path: sub }), /仓库最外层/);
});

test('添加本地项目：相对路径、受保护目录都拒，配置不变', async (t) => {
  const a = fixture(t), c = ui(a);
  await assert.rejects(c.action({ action: 'add-project', path: 'relative/dir' }), /完整路径/);
  await assert.rejects(c.action({ action: 'add-project', path: '' }), /完整路径/);
  await assert.rejects(c.action({ action: 'add-project', path: a.dir }), /受保护目录/);
  assert.deepEqual(settings.read(a.dir).projects.map((p) => p.id), ['demo']);
});

test('选文件夹窗口：读回选中的路径（多字节字分两段到也不乱），取消回空，起不来或非 Windows 报错让手填', async () => {
  const fake = (chunks, code = 0) => () => {
    const p = new EventEmitter(); p.stdout = new PassThrough(); p.kill = () => {};
    setImmediate(() => { for (const c of chunks) p.stdout.write(c); p.stdout.end(); setImmediate(() => p.emit('close', code)); });
    return p;
  };
  const dir = 'G:\\工作\\项目';
  const bytes = Buffer.from(dir, 'utf8'), cut = bytes.indexOf(Buffer.from('作')) + 1;
  assert.deepEqual(await pickDir(fake([bytes.subarray(0, cut), bytes.subarray(cut)]), 'win32'), { path: path.win32.isAbsolute(dir) && path.isAbsolute(dir) ? dir : '' });
  assert.deepEqual(await pickDir(fake([]), 'win32'), { path: '' }, '点了取消');
  // 标题：回环版不提 git（N2 ⑦ 走查），控制台版照旧；标题真的进了脚本
  assert.equal(pickTitle('loop'), '选一个要处理的文件夹');
  assert.match(pickTitle('personal'), /git 仓库的顶层/);
  let script = '';
  const spy = (exe, args, o) => { script = Buffer.from(args[args.length - 1], 'base64').toString('utf16le'); return fake([])(exe, args, o); };
  await pickDir(spy, 'win32', pickTitle('loop'));
  assert.match(script, /Pick\(\$f\.Handle, '选一个要处理的文件夹'/);
  assert.doesNotMatch(script, /@TITLE@|git/);
  // 前台锁：弹之前把隐形小窗推到前台（挂前台窗口的输入线程，用完解开），不拿别的窗口当父窗口
  assert.match(script, /\$f\.Show\(\); \[VpscPickDir\]::Raise\(\$f\.Handle\)/);
  assert.match(script, /AttachThreadInput\(self, other, true\)[\s\S]*finally \{ if \(joined\) AttachThreadInput\(self, other, false\)/);
  assert.deepEqual(await pickDir(fake([Buffer.from('relative')]), 'win32'), { path: '' }, '不是绝对路径的一律不认');
  await assert.rejects(pickDir(fake([], 1), 'win32'), /直接填文件夹路径/);
  await assert.rejects(pickDir(fake([]), 'linux'), /直接填文件夹路径/);
  // 一个窗口还开着时不再开第二个
  let release;
  const slow = () => { const p = new EventEmitter(); p.stdout = new PassThrough(); p.kill = () => {}; release = () => { p.stdout.end(); p.emit('close', 0); }; return p; };
  const first = pickDir(slow, 'win32');
  await assert.rejects(pickDir(fake([]), 'win32'), /已经开着/);
  release(); await first;
});

test('批准卡「加进允许清单并开跑」：只往这个项目追加、去重，别的设置不动；项目没登记或命令不合法就拒', async (t) => {
  const a = fixture(t), c = ui(a);
  const long = 'node -e "const fs=require(\'fs\');if(!fs.statSync(\'CODE_MANUAL.md\').size)process.exit(1)"';
  await c.action({ action: 'allow-verify', project: 'demo', cmds: [long, long, 'node check.js'] });
  const p = settings.read(a.dir).projects[0];
  assert.deepEqual(p.verify, ['node check.js', long], '原有的留着，新的只加一次');
  await c.action({ action: 'allow-verify', project: 'demo', cmds: [long] });
  assert.equal(settings.read(a.dir).projects[0].verify.length, 2, '再点一次不重复');
  await assert.rejects(c.action({ action: 'allow-verify', project: 'nope', cmds: [long] }), /还没加进来/);
  for (const cmds of [[], ['  '], ['a\0b'], [1], 'node x.js']) await assert.rejects(c.action({ action: 'allow-verify', project: 'demo', cmds }), /验收命令无效/);
  assert.deepEqual(settings.read(a.dir).projects[0].verify, ['node check.js', long]);
});

test('第一次派任务到普通文件夹：自动 git init + 一份快照（依赖目录不进），再派不重复建；文件内容不动', async (t) => {
  const a = fixture(t);
  const { ensureRepo } = require('../../local/node-work.js');
  const plain = path.join(a.temp, '普通项目');
  fs.mkdirSync(path.join(plain, 'node_modules', 'x'), { recursive: true });
  fs.writeFileSync(path.join(plain, 'main.py'), 'print(1)\r\n'); fs.writeFileSync(path.join(plain, 'node_modules', 'x', 'i.js'), '1');
  const logs = [];
  const root = await ensureRepo({ path: plain }, a.dir, (x) => logs.push(x));
  assert.equal(root, fs.realpathSync.native(plain));
  const git = (...args) => execFileSync('git', args, { cwd: plain, encoding: 'utf8' }).trim();
  assert.deepEqual(git('ls-files').split('\n'), ['main.py'], 'node_modules 不进快照');
  assert.equal(git('log', '--format=%an|%s'), '回环|回环：第一次派任务前的快照');
  assert.match(logs[0], /先存一份快照/);
  assert.equal(fs.readFileSync(path.join(plain, 'main.py'), 'utf8'), 'print(1)\r\n');
  assert.ok(!fs.existsSync(path.join(plain, '.gitignore')), '不往文件夹里写 .gitignore');
  await ensureRepo({ path: plain }, a.dir, (x) => logs.push(x));
  assert.equal(git('rev-list', '--count', 'HEAD'), '1'); assert.equal(logs.length, 1);
  // 加成项目后 projectRoot（派任务的严格检查）认它
  assert.equal(settings.projectRoot(plain, a.dir), root);
});

test('外层文件夹里套着好几个项目：不自动建快照，说清楚派给里面具体的项目', async (t) => {
  const a = fixture(t);
  const { ensureRepo } = require('../../local/node-work.js');
  const outer = path.join(a.temp, '工作区');
  repo(path.join(outer, 'shop')); repo(path.join(outer, 'tools', 'cli'));
  fs.writeFileSync(path.join(outer, '说明.md'), 'x');
  await assert.rejects(ensureRepo({ path: outer }, a.dir), /里面有 2 个项目（.*shop.*）.*自动分到具体的那一个/);
  assert.ok(!fs.existsSync(path.join(outer, '.git')), '外层没被 git init');
  // 文件数先超上限、项目排在后面时也认成工作区，不误报「文件太多」（12-12 实测 demo1：一个大目录排在前面）
  const big = path.join(outer, 'aaa-素材');
  fs.mkdirSync(big);
  for (let i = 0; i <= 20000; i++) fs.writeFileSync(path.join(big, i + '.txt'), '');
  await assert.rejects(ensureRepo({ path: outer }, a.dir), /里面有 2 个项目（.*shop.*）/);
  fs.rmSync(big, { recursive: true, force: true });
  // 但外层可以加成项目（主控对话、Code 会话看整个文件夹）
  const c = ui(a);
  assert.equal((await c.action({ action: 'add-project', path: outer })).existed, false);
});
