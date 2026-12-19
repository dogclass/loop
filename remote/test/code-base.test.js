'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const codeBase = require('../code-base.js');

function tmp(t) {
  // 放在主目录下：Windows 上系统临时目录在 AppData 里，属于不能存底的受保护位置
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.homedir(), 'vpsc-code-base-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10 }));
  return dir;
}

function bigFolder(t) {
  const root = tmp(t);
  const video = path.join(root, '宣传视频'), code = path.join(root, 'web');
  fs.mkdirSync(video); fs.mkdirSync(code);
  const projects = [
    { id: 'big', label: 'demo', path: root },
    { id: 'big.v', label: '宣传视频', path: video, parent: 'big', kind: 'video' },
    { id: 'big.w', label: 'web', path: code, parent: 'big', kind: 'code' },
    { id: 'other', label: 'other', path: path.join(root, '..') },
  ];
  return { root, video, code, projects };
}
function fakes(gitDirs = new Set()) {
  const ensured = [];
  return {
    ensured,
    isGit: async (dir) => gitDirs.has(dir),
    ensure: async (dir) => { ensured.push(dir); gitDirs.add(dir); return { hybrid: false }; },
  };
}

test('已是 Git 的文件夹和主目录本身：什么都不做、不提示', async (t) => {
  const dir = tmp(t);
  const f = fakes(new Set([dir]));
  assert.deepEqual(await codeBase.prepare({ cwd: dir, text: '改个按钮', isGit: f.isGit, ensure: f.ensure }), { cwd: dir, notes: [] });
  const g = fakes();
  assert.deepEqual(await codeBase.prepare({ cwd: dir, home: dir, isGit: g.isGit, ensure: g.ensure }), { cwd: dir, notes: [] });
  assert.equal(g.ensured.length, 0);
});

test('普通文件夹：自动存底并说清之后能恢复原样；视频文件夹说明原片不存底', async (t) => {
  const dir = tmp(t);
  const f = fakes();
  const r = await codeBase.prepare({ cwd: dir, text: '整理一下', isGit: f.isGit, ensure: f.ensure });
  assert.deepEqual(f.ensured, [dir]);
  assert.match(r.notes[0], /存了一份底.*恢复原样/);
  const h = await codeBase.prepare({ cwd: dir, isGit: async () => false, ensure: async () => ({ hybrid: true }) });
  assert.match(h.notes[0], /小文件.*原片/);
});

test('大文件夹：第一句话认得出就进子项目并存底；认不出不猜、不存底，说清怎么点名', async (t) => {
  const b = bigFolder(t);
  const f = fakes(new Set([b.code])); // web 本来就是 Git 项目
  const r = await codeBase.prepare({ cwd: b.root, text: '给第3集降噪', projects: b.projects, isGit: f.isGit, ensure: f.ensure });
  assert.equal(r.cwd, b.video);
  assert.equal(r.placed.label, '宣传视频');
  assert.match(r.notes[0], /已在『宣传视频』里处理（按任务内容判断/);
  assert.deepEqual(f.ensured, [b.video], '只给落到的子项目存底，不给整个大文件夹存底');

  const named = await codeBase.prepare({ cwd: b.root, text: '看看 web 里的报错', projects: b.projects, isGit: f.isGit, ensure: f.ensure });
  assert.equal(named.cwd, b.code);
  assert.equal(named.notes.length, 1, '子项目已经是 Git：只说进了哪里，不再存底');

  const g = fakes();
  const ask = await codeBase.prepare({ cwd: b.root, text: '帮我看看这里有什么', projects: b.projects, isGit: g.isGit, ensure: g.ensure });
  assert.equal(ask.cwd, b.root);
  assert.equal(g.ensured.length, 0);
  assert.match(ask.notes[0], /里有 2 个子项目.*不能一键恢复.*『宣传视频』、『web』/);
  const split = await codeBase.prepare({ cwd: b.root, text: '前端 web 改按钮，宣传视频换片头', projects: b.projects, isGit: g.isGit, ensure: g.ensure });
  assert.equal(split.cwd, b.root);
  assert.match(split.notes[0], /涉及好几个/);
});

test('存底失败不拦对话：原因换成大白话', async (t) => {
  const dir = tmp(t);
  const fail = (msg) => codeBase.prepare({ cwd: dir, isGit: async () => false, ensure: async () => { throw Error(msg); } });
  assert.match((await fail('派任务需要本机装 Git：……')).notes[0], /没能自动存底.*没装 Git.*git-scm\.com/);
  assert.match((await fail('「x」文件太多（超过 20000 个或 2 GB），……')).notes[0], /文件太多/);
  assert.match((await fail('项目与受保护目录重叠')).notes[0], /这个位置不能存底/);
  assert.match((await fail('给文件夹存快照失败，文件夹没被改动：磁盘满了')).notes[0], /不能一键恢复：磁盘满了$/);
});

test('真实存底：普通文件夹 git init 并提交一次；主目录受保护不存底', async (t) => {
  const dir = tmp(t);
  const state = tmp(t);
  fs.writeFileSync(path.join(dir, 'note.txt'), 'hello\n');
  fs.mkdirSync(path.join(dir, 'node_modules')); fs.writeFileSync(path.join(dir, 'node_modules', 'x.js'), '1');
  assert.deepEqual(await codeBase.ensureLocal(dir, state), { hybrid: false });
  const files = cp.execFileSync('git', ['ls-files'], { cwd: dir, encoding: 'utf8' }).trim().split('\n');
  assert.deepEqual(files, ['note.txt'], '依赖目录不进存底');
  assert.equal(cp.execFileSync('git', ['rev-list', '--count', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim(), '1');
  await assert.rejects(codeBase.ensureLocal(os.homedir(), state), /受保护|重叠/);
});

test('Code 页存底也认回环自带的 Git（和节点共用数据目录；N2 ⑦ 走查原来说「没装 Git」）', async (t) => {
  const dir = tmp(t), state = tmp(t);
  const own = path.join(state, 'tools', 'git', '2.56.1.2', 'cmd');
  fs.mkdirSync(own, { recursive: true });
  fs.writeFileSync(path.join(own, 'git.exe'), 'x');
  fs.writeFileSync(path.join(state, 'tools', 'git', 'current.json'), JSON.stringify({ version: '2.56.1.2' }));
  fs.writeFileSync(path.join(dir, 'note.txt'), 'hello\n');
  const cfg = require('../../local/node-config.js');
  const prev = process.env.PATH;
  t.after(() => { process.env.PATH = prev; cfg.useOwnGit(''); });
  await codeBase.ensureLocal(dir, state); // 这台开发机 PATH 上有 Git，真存底照常
  process.env.PATH = state; // 再把系统 Git 拿掉：控制端这边应已认得数据目录里那份
  if (process.platform === 'win32') assert.equal(cfg.gitBinary(), path.join(own, 'git.exe'));
  else assert.throws(() => cfg.gitBinary(), /找不到本机 Git/); // 自带 Git 只给 Windows
});

test('没登记过的大文件夹（刚用「选别的文件夹」挑的）：当场扫子项目，第一句话点名就进去', async (t) => {
  const root = tmp(t), code = path.join(root, 'vps-console'), video = path.join(root, '宣传视频', '第3集');
  fs.mkdirSync(path.join(code, '.git'), { recursive: true }); fs.writeFileSync(path.join(code, 'package.json'), '{}');
  fs.mkdirSync(video, { recursive: true }); fs.writeFileSync(path.join(video, '镜头1.mp4'), Buffer.alloc(4096));
  const kids = await codeBase.scanLocal(root);
  assert.deepEqual(kids.map(k => k.label).sort(), ['vps-console', '宣传视频/第3集'].sort());
  const f = fakes(new Set([code]));
  const r = await codeBase.prepare({ cwd: root, text: '修 vps-console 的一个小 bug', projects: [], isGit: f.isGit, ensure: f.ensure, scan: codeBase.scanLocal });
  assert.equal(r.cwd, code); assert.equal(r.placed.label, 'vps-console'); assert.deepEqual(f.ensured, []);
  // 扫描卡住不拦对话：15 秒内没结果就当没有子项目（这里用立刻失败代替）
  const r2 = await codeBase.prepare({ cwd: root, text: 'x', projects: [], isGit: async () => false, ensure: async () => ({}), scan: async () => { throw Error('boom'); } });
  assert.equal(r2.cwd, root);
  // 不是大文件夹：扫出来是空的
  const plain = tmp(t); fs.writeFileSync(path.join(plain, 'a.txt'), 'x');
  assert.deepEqual(await codeBase.scanLocal(plain), []);
});

// ---- 存底不卡对话 A ----
test('找子项目到 15 秒（这里缩短）不只是不等了：底下的遍历真的停下，读目录次数不再涨', async (t) => {
  const root = tmp(t);
  fs.mkdirSync(path.join(root, 'app', '.git'), { recursive: true });
  for (let i = 0; i < 30; i++) { fs.mkdirSync(path.join(root, 'app', 'd' + i)); fs.writeFileSync(path.join(root, 'app', 'd' + i, 'a.js'), '1'); }
  let reads = 0;
  const delay = (ms) => new Promise((r) => setTimeout(r, ms));
  const LAG = 20; // 每读一个目录慢一点，模拟 USB 机械盘
  const slow = (orig) => async (...a) => { reads++; await delay(LAG); return orig(...a); };
  t.mock.method(fs.promises, 'opendir', slow(fs.promises.opendir));
  t.mock.method(fs.promises, 'readdir', slow(fs.promises.readdir));
  const at = Date.now();
  const r = await codeBase.prepare({ cwd: root, text: '改 app', isGit: async () => false, ensure: async () => ({}), scan: codeBase.scanLocal, scanMs: 100 });
  assert.equal(r.cwd, root, '超时当没有子项目');
  assert.ok(Date.now() - at < 1000, '到点就往下走');
  const seen = reads;
  for (const end = Date.now() + 300; Date.now() < end; await delay(10)) assert.equal(reads, seen, '超时之后遍历计数不再涨');
  assert.ok(seen < 30);
  // 会话被取消：同样中止底下的遍历
  const ac = new AbortController();
  const p = codeBase.prepare({ cwd: root, text: 'x', isGit: async () => false, ensure: async () => ({}), scan: codeBase.scanLocal, signal: ac.signal });
  const before = reads;
  for (const end = Date.now() + 5000; reads < before + 2 && Date.now() < end;) await delay(5);
  ac.abort();
  await p;
  const after = reads;
  for (const end = Date.now() + 200; Date.now() < end; await delay(10)) assert.equal(reads, after, '取消之后遍历计数不再涨');
});

test('同一次开聊只遍历一遍：判断视频文件夹那一趟的结论直接给存底用', async (t) => {
  const dir = tmp(t), state = tmp(t);
  for (let i = 0; i < 5; i++) fs.writeFileSync(path.join(dir, i + '.txt'), String(i));
  const pm = require('../../local/project-map.js');
  let walks = 0;
  const walk = pm.walkFolder;
  t.mock.method(pm, 'walkFolder', (...a) => { walks++; return walk(...a); });
  assert.deepEqual(await codeBase.ensureLocal(dir, state), { hybrid: false });
  assert.equal(walks, 1);
  assert.equal(cp.execFileSync('git', ['ls-files'], { cwd: dir, encoding: 'utf8' }).trim().split('\n').length, 5);
});
