'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { gitRepo } = require('./helpers/git-fixture.js');

const preload = require.resolve('../../tools/test/spawn-count.js');
const fixture = require.resolve('./helpers/git-fixture.js');
const stdio = ['ignore', 'pipe', 'pipe'];
function temporary(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-fixture-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}
const git = (cwd, args, env = process.env) => execFileSync('git', args, { cwd, env, stdio, encoding: 'utf8' });
const runNode = (cwd, args, env) => execFileSync(process.execPath, args, { cwd, env, stdio, encoding: 'utf8' });
const records = file => fs.readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line));

test('同键只在首次建仓和生成补丁时起 git，退出清理模板', t => {
  const dir = temporary(t);
  const counts = [];
  for (const times of [1, 2]) {
    const cwd = path.join(dir, String(times)), log = path.join(cwd, 'counts.jsonl');
    fs.mkdirSync(cwd);
    const env = { ...process.env, NODE_OPTIONS: '', VPSC_SPAWN_COUNT: log, TMP: cwd, TEMP: cwd, TMPDIR: cwd };
    runNode(cwd, ['-r', preload, '-e', `
      const { gitRepo } = require(process.argv[1]);
      for (let i = 0; i < Number(process.argv[2]); ++i) {
        const patch = gitRepo('copy' + i, { text: 'before\\n' }, { autocrlf: false, patch: { text: 'after\\n' } });
        require('node:fs').writeFileSync('patch' + i, patch);
      }
    `, fixture, String(times)], env);
    counts.push(records(log).reduce((n, row) => n + (row.counts.git || 0), 0));
    assert.ok(!fs.readdirSync(cwd).some(name => name.startsWith('vpsc-git-templates-')));
    const patch = fs.readFileSync(path.join(cwd, 'patch0'), 'utf8');
    assert.match(patch, /-before\n\+after/);
    if (times === 2) assert.equal(fs.readFileSync(path.join(cwd, 'patch1'), 'utf8'), patch);
    assert.equal(git(path.join(cwd, 'copy' + (times - 1)), ['status', '--porcelain']), '');
  }
  assert.ok(counts[0] > 0);
  assert.equal(counts[1] - counts[0], 0);
});

test('副本和真建的仓库有相同的树、作者、分支和唯一提交信息', t => {
  const dir = temporary(t), real = path.join(dir, 'real'), copy = path.join(dir, 'copy');
  const data = Buffer.from([0, 13, 10, 255]), email = 'fixture' + '@' + 'example.invalid';
  fs.mkdirSync(real);
  git(real, ['init', '-q', '-b', 'topic']);
  fs.writeFileSync(path.join(real, 'data'), data);
  git(real, ['add', '.']);
  git(real, ['-c', 'user.name=Fixture', '-c', 'user.email=' + email, 'commit', '-qm', '基线']);
  gitRepo(copy, { data }, { message: '基线', name: 'Fixture', emailUser: 'fixture', branch: 'topic' });
  for (const args of [['rev-parse', 'HEAD^{tree}'], ['symbolic-ref', 'HEAD'], ['log', '--format=%s|%an|%ae']]) {
    assert.equal(git(copy, args), git(real, args));
  }
  assert.equal(git(copy, ['rev-list', '--count', 'HEAD']).trim(), '1');
  assert.equal(git(copy, ['status', '--porcelain']), '');
  assert.equal(git(copy, ['config', '--local', '--list']), git(real, ['config', '--local', '--list']));
});

test('修改工作区、暂存区和本地配置都不会改到其它副本或模板', t => {
  const dir = temporary(t), files = { a: 'A', b: 'B' };
  const [one, two, three] = ['one', 'two', 'three'].map(n => path.join(dir, n));
  gitRepo(one, files); gitRepo(two, files);
  fs.writeFileSync(path.join(one, 'a'), 'one');
  git(one, ['add', 'a']);
  git(one, ['config', 'fixture.copy', 'one']);
  fs.writeFileSync(path.join(two, 'b'), 'two');
  assert.equal(git(one, ['status', '--porcelain']).trimEnd(), 'M  a');
  assert.equal(git(two, ['status', '--porcelain']).trimEnd(), ' M b');
  gitRepo(three, files);
  assert.equal(git(three, ['status', '--porcelain']), '');
  assert.doesNotMatch(git(three, ['config', '--local', '--list']), /fixture\.copy/);
  assert.equal(fs.readFileSync(path.join(three, 'a'), 'utf8'), 'A');
  assert.equal(fs.readFileSync(path.join(three, 'b'), 'utf8'), 'B');
});

test('按传入的 HOME、PATH 和 GIT_CONFIG_NOSYSTEM 建模板并区分环境', t => {
  const dir = temporary(t);
  for (const branch of ['first', 'second']) {
    const home = path.join(dir, branch), real = path.join(home, 'real'), copy = path.join(home, 'copy');
    fs.mkdirSync(real, { recursive: true });
    const env = { ...process.env, HOME: home, USERPROFILE: home, GIT_CONFIG_NOSYSTEM: '1',
      PATH: process.platform === 'win32' ? process.env.PATH : '/usr/bin:/bin', GIT_CONFIG_GLOBAL: path.join(home, '.gitconfig') };
    git(home, ['config', '--global', 'init.defaultBranch', branch], env);
    git(real, ['init', '-q'], env);
    fs.writeFileSync(path.join(real, 'text'), 'before\n');
    git(real, ['add', '.'], env);
    git(real, ['-c', 'user.name=test', '-c', 'user.email=test' + '@' + 'example.invalid', 'commit', '-qm', 'base'], env);
    gitRepo(copy, { text: 'before\n' }, { env });
    for (const args of [['status', '--porcelain'], ['rev-parse', 'HEAD^{tree}'], ['config', '--local', '--list']]) {
      assert.equal(git(copy, args, env), git(real, args, env));
    }
    assert.equal(git(copy, ['branch', '--show-current'], env).trim(), branch);
  }
});

test('中文目录、子目录文件名和提交字节原样复制', t => {
  const dir = temporary(t), files = { '目录/内层/笔记': '示例\n' };
  for (const sub of ['原件', '副本']) {
    const repo = path.join(dir, sub);
    gitRepo(repo, files);
    assert.equal(fs.readFileSync(path.join(repo, '目录/内层/笔记'), 'utf8'), '示例\n');
    assert.equal(git(repo, ['show', 'HEAD:目录/内层/笔记']), '示例\n');
  }
});

test('core.autocrlf=false 的副本保留 LF 和本地作者配置', t => {
  const dir = temporary(t);
  for (const sub of ['one', 'two']) {
    const repo = path.join(dir, sub);
    gitRepo(repo, { text: 'before\n' }, { autocrlf: false, localAuthor: true });
    assert.equal(git(repo, ['config', '--local', 'core.autocrlf']).trim(), 'false');
    assert.equal(git(repo, ['config', '--local', 'user.email']).trim(), 'test' + '@' + 'example.invalid');
    assert.deepEqual(fs.readFileSync(path.join(repo, 'text')), Buffer.from('before\n'));
  }
});

test('预载关闭时无副作用，开启时七个接口按文件计数并按总数排序', t => {
  const dir = temporary(t), log = path.join(dir, 'counts.jsonl');
  const env = { ...process.env, NODE_OPTIONS: '' };
  delete env.VPSC_SPAWN_COUNT;
  runNode(dir, ['-e', `
    const cp = require('node:child_process'), before = { ...cp };
    const listeners = process.listenerCount('exit');
    require(process.argv[1]);
    require('node:assert/strict').deepEqual({ ...cp }, before);
    require('node:assert/strict').equal(process.listenerCount('exit'), listeners);
  `, preload], env);
  assert.deepEqual(fs.readdirSync(dir), []);
  env.VPSC_SPAWN_COUNT = path.basename(log);
  const less = path.join(dir, 'few.test.js'), more = path.join(dir, 'many.test.js');
  fs.writeFileSync(less, "require('node:child_process').spawnSync('git', ['--version'], { stdio: 'ignore' });");
  fs.mkdirSync(path.join(dir, 'nested'));
  fs.writeFileSync(path.join(dir, 'nested/child.js'), "require('node:child_process').spawnSync('git', ['--version'], { stdio: 'ignore' });");
  const command = path.join(dir, 'fixture tool.cmd');
  fs.writeFileSync(command, process.platform === 'win32' ? '@echo off\r\n' : '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fs.writeFileSync(more, `
    const cp = require('node:child_process'), { promisify } = require('node:util');
    const git = ['--version'], quiet = { stdio: 'ignore' };
    cp.spawn('git', git, quiet);
    cp.spawnSync('git', git, quiet);
    cp.execFile('git', git);
    cp.execFileSync('git', git, quiet);
    cp.exec('git --version');
    cp.execSync('"' + process.argv[2] + '"', quiet);
    cp.fork('./child.js', [], { cwd: 'nested', stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    Promise.all([promisify(cp.execFile)('git', git), promisify(cp.exec)('git --version')])
      .catch(error => { throw error; });
  `);
  runNode(dir, ['-r', preload, less], env);
  runNode(dir, ['-r', preload, more, command], env);
  const rel = f => path.relative(path.resolve(__dirname, '../..'), f).split(path.sep).join('/');
  const rows = records(log);
  assert.deepEqual(rows.find(row => row.file === rel(less)).counts, { git: 1 });
  assert.deepEqual(rows.find(row => row.file === rel(more) && row.counts['fixture tool']).counts,
    { git: 7, 'fixture tool': 1, [path.basename(process.execPath).replace(/\.exe$/i, '')]: 1 });
  assert.ok(rows.some(row => row.file === rel(more) && row.counts.git === 1));
  env.NODE_OPTIONS = '--require=' + JSON.stringify(preload);
  assert.deepEqual(runNode(dir, [preload, 'report', log], env).trimEnd().split(/\r?\n/),
    ['total\tgit\tfile', '10\t8\t' + rel(more), '1\t1\t' + rel(less)]);
});
