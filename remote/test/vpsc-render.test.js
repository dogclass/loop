'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { parseArgs, defaultName, findRoot, cleanStages, moveTree, lastError } = require('../vpsc-render.js');

const SCRIPT = path.join(__dirname, '..', 'vpsc-render.js');

function tmpDir(t) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-render-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true, maxRetries: 5 }));
  return d;
}
function run(home, cwd, args) {
  return new Promise((resolve) => {
    execFile(process.execPath, [SCRIPT, ...args], { windowsHide: true, cwd, env: { ...process.env, HOME: home, USERPROFILE: home } },
      (err, stdout, stderr) => resolve({ code: err ? err.code : 0, stdout, stderr }));
  });
}
const events = (home) => {
  const f = path.join(home, '.config', 'vpsc', 'events.jsonl');
  return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
};
const stages = (home) => { try { return fs.readdirSync(path.join(home, '.cache', 'vpsc-render')); } catch { return []; } };

test('parseArgs 拆出 --to / --name 和命令，-- 之后的原样当命令', () => {
  assert.deepEqual(parseArgs(['--to', '/o', '--name', 'n', '--', 'node', '--to', 'x']), { to: '/o', name: 'n', cmd: ['node', '--to', 'x'] });
  assert.deepEqual(parseArgs(['node', 'build.js']), { to: '', name: '', cmd: ['node', 'build.js'] });
  assert.deepEqual(parseArgs(['--help']), { usage: 0 });
  assert.deepEqual(parseArgs(['--to', '/o']), { usage: 2 });
  assert.deepEqual(parseArgs(['--']), { usage: 2 });
  assert.equal(defaultName(['node', '/w/build.js', '--fast', 'W04', 'v5']), 'W04 v5');
  assert.equal(defaultName(['node', '/w/build.js']), 'node build.js');
});

test('findRoot 往上找含「成片」的目录，找不到返回空；cleanStages 只清过期的', (t) => {
  const d = tmpDir(t);
  fs.mkdirSync(path.join(d, 'root', '成片'), { recursive: true });
  fs.mkdirSync(path.join(d, 'root', 'a', 'b'), { recursive: true });
  assert.equal(findRoot(path.join(d, 'root', 'a', 'b')), path.join(d, 'root'));
  assert.equal(findRoot(path.join(d, 'root')), path.join(d, 'root'));
  fs.writeFileSync(path.join(d, 'other'), '');
  // 「成片」是文件不算
  fs.mkdirSync(path.join(d, 'x')); fs.writeFileSync(path.join(d, 'x', '成片'), '');
  assert.equal(findRoot(path.join(d, 'x')), findRoot(d));

  const sr = path.join(d, 'stage');
  fs.mkdirSync(path.join(sr, 'old', 'sub'), { recursive: true });
  fs.mkdirSync(path.join(sr, 'new'));
  const old = new Date(Date.now() - 4 * 86400e3);
  fs.utimesSync(path.join(sr, 'old'), old, old);
  cleanStages(sr);
  assert.deepEqual(fs.readdirSync(sr), ['new']);
  cleanStages(path.join(d, '没有这个目录')); // 第一次运行：目录还不存在也不报错
});

test('moveTree 按相对路径把整棵树移过去，目标已有的目录照用', (t) => {
  const d = tmpDir(t), src = path.join(d, 'src'), dst = path.join(d, 'dst');
  fs.mkdirSync(path.join(src, '成片', 'W04'), { recursive: true });
  fs.writeFileSync(path.join(src, '成片', 'W04', 'a.mp4'), 'A');
  fs.writeFileSync(path.join(src, '成片', 'b.srt'), 'B');
  fs.mkdirSync(path.join(dst, '成片'), { recursive: true });
  fs.writeFileSync(path.join(dst, '成片', 'keep.txt'), 'K');
  const moved = moveTree(src, dst).sort();
  assert.deepEqual(moved, [path.join('成片', 'W04', 'a.mp4'), path.join('成片', 'b.srt')].sort());
  assert.equal(fs.readFileSync(path.join(dst, '成片', 'W04', 'a.mp4'), 'utf8'), 'A');
  assert.equal(fs.readFileSync(path.join(dst, '成片', 'keep.txt'), 'utf8'), 'K');
  assert.deepEqual(fs.readdirSync(path.join(src, '成片', 'W04')), []);
  assert.throws(() => moveTree(path.join(d, 'nope'), dst), { code: 'ENOENT' });
});

test('lastError 从 stderr 尾巴挑最后一条像原因的行，跳过调用栈和 Node 版本行', () => {
  assert.equal(lastError('开始\nError: 素材不存在\n    at main (x.js:1)\n\nNode.js v20.1.0\n'), 'Error: 素材不存在');
  assert.equal(lastError('第一行\n最后一行\n'), '最后一行');
  assert.equal(lastError(''), '');
});

test('渲染成功：成品从临时目录移进成片，临时目录删掉，弹「渲染完成」', async (t) => {
  const d = tmpDir(t), home = path.join(d, 'home'), root = path.join(d, '宣传视频');
  fs.mkdirSync(home);
  fs.mkdirSync(path.join(root, '成片'), { recursive: true });
  fs.mkdirSync(path.join(root, '源文件', '剪辑'), { recursive: true });
  const code = "const fs=require('fs'),p=require('path'),s=process.env.VPSC_STAGE;"
    + "fs.mkdirSync(p.join(s,'成片','W04'),{recursive:true});fs.writeFileSync(p.join(s,'成片','W04','a.mp4'),'video');";
  const r = await run(home, path.join(root, '源文件', '剪辑'), ['--name', 'W04 v5', '--', process.execPath, '-e', code]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(fs.readFileSync(path.join(root, '成片', 'W04', 'a.mp4'), 'utf8'), 'video');
  assert.deepEqual(stages(home), []);
  const ev = events(home);
  assert.equal(ev.length, 1);
  assert.deepEqual([ev[0].level, ev[0].title], ['ok', '渲染完成']);
  assert.match(ev[0].msg, /a\.mp4 · .* 分钟 · 正在同步回本机/);
});

test('渲染失败：退出码原样返回，半成品留在临时目录，提醒里带出错原因', async (t) => {
  const d = tmpDir(t), home = path.join(d, 'home'), out = path.join(d, 'out');
  fs.mkdirSync(home); fs.mkdirSync(out);
  const code = "const fs=require('fs'),p=require('path');fs.writeFileSync(p.join(process.env.VPSC_STAGE,'half.mp4'),'x');"
    + "process.stderr.write('Error: 素材不存在\\n    at main (build.js:3)\\n');process.exit(3);";
  const r = await run(home, d, ['--to', out, '--name', '考点', '--', process.execPath, '-e', code]);
  assert.equal(r.code, 3);
  assert.match(r.stderr, /失败（退出码 3）/);
  assert.deepEqual(fs.readdirSync(out), []);
  const left = stages(home);
  assert.equal(left.length, 1);
  assert.deepEqual(fs.readdirSync(path.join(home, '.cache', 'vpsc-render', left[0])), ['half.mp4']);
  const ev = events(home);
  assert.deepEqual([ev[0].level, ev[0].title], ['err', '渲染失败']);
  assert.match(ev[0].msg, /^考点 · 退出码 3 · .* · Error: 素材不存在$/);
});

test('找不到「成片」又没给 --to 时直接退出码 2，不建临时目录；没给命令打印用法', async (t) => {
  const d = tmpDir(t), home = path.join(d, 'home');
  fs.mkdirSync(home);
  const r = await run(home, home, ['--', process.execPath, '-e', '']);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /找不到「成片」/);
  assert.deepEqual(stages(home), []);
  const u = await run(home, home, ['--to', d]);
  assert.equal(u.code, 2);
  assert.match(u.stdout, /用法/);
  assert.equal((await run(home, home, ['-h'])).code, 0);
});
