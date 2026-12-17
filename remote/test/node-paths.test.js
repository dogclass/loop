'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { inside, confDir } = require('../platform/paths.js');
test('目录按分隔符比较，缺少的平台函数立即报错', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'board6-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'Project');
  fs.mkdirSync(dir); fs.mkdirSync(dir + '-old');
  assert.ok(inside(path.join(dir, 'nested', 'new.txt'), dir));
  assert.ok(inside(dir, dir)); assert.ok(!inside(dir + '-old', dir));
  assert.equal(inside(path.join(root, 'project', 'a'), dir), process.platform === 'win32');
  assert.equal(confDir(root), path.join(root, '.config', 'vpsc'));
  assert.throws(() => require('../platform/index.js').spawnTree, /平台未实现/);
});
test('并发复制时上级目录在两次检查之间被建好，照样判在项目内', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'node-paths-race-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, '答案'), orig = fs.realpathSync.native;
  let raced = false;
  // 模拟另一个复制任务：解析这一级目录报 ENOENT 的同时，它刚好被建出来
  t.mock.method(fs.realpathSync, 'native', p => {
    if (!raced && path.resolve(p) === dir) {
      raced = true; fs.mkdirSync(dir);
      throw Object.assign(Error('ENOENT: ' + p), { code: 'ENOENT' });
    }
    return orig(p);
  });
  assert.ok(inside(path.join(dir, '原件.docx'), root));
  assert.ok(raced);
});
test('Windows 临时目录 8.3 短名和长名指向同一个项目', { skip: process.platform !== 'win32' && '8.3 短名只在 Windows 文件系统上产生' }, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'Board Six Project-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // 原样传参：不加 windowsVerbatimArguments 时 Node 会给整段加引号转义，%~sI 拿到的是带引号的乱码路径
  const short = execFileSync('cmd.exe', ['/d /s /c "for %I in ("' + dir + '") do @echo %~sI"'], { encoding: 'utf8', windowsVerbatimArguments: true }).trim();
  if (short.toLowerCase() === dir.toLowerCase()) return t.skip('临时卷关闭了 8.3 短名生成');
  assert.ok(inside(short + '/future', dir)); assert.ok(inside(dir, short));
});

test('项目的现有目录链接按真实父目录判断，新文件也遵循同一边界', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'node-paths-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo'), other = path.join(root, 'other');
  fs.mkdirSync(repo); fs.mkdirSync(other);
  const link = path.join(repo, 'link');
  // Windows 目录联接的目标带 8.3 短名（临时目录常见 USERNA~1）时联接本身是坏的、stat 都报 UNKNOWN，所以用展开后的长路径建
  fs.symlinkSync(fs.realpathSync.native(other), link, process.platform === 'win32' ? 'junction' : 'dir');
  // 父进程开了 Windows 重定向保护（如在 Claude Code 里跑）时，普通用户建的联接是「不受信任的装入点」，stat 报 UNKNOWN；
  // 这种环境测不了联接解析（inside 抛错 = 拒绝，方向安全），跳过；普通控制台和 CI 照常测
  try { fs.statSync(link); } catch (e) { if (process.platform === 'win32' && e.code === 'UNKNOWN') return t.skip('当前进程不信任目录联接（重定向保护）'); throw e; }
  assert.equal(inside(path.join(link, 'new-file'), repo), false);
  assert.equal(inside(path.join(link, 'new-file'), other), true);
});
