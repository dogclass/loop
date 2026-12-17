'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const uf = require('../codex-usage-files.js');

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'cuf-')); }
function rollout(home, day, name, text = '{}\n') {
  const d = path.join(home, '.codex', 'sessions', '2026', '12', day);
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, name), text);
}

test('单结束前把会话记录挪进按账号分的归档，登录文件不动；重复清理不重复挪', async () => {
  const HOME = tmp(), CONF = path.join(HOME, '.config', 'vpsc');
  const exec = path.join(HOME, '.cache', 'vpsc-flow', 'job-a', 'executor-home');
  fs.mkdirSync(path.join(exec, '.codex'), { recursive: true });
  fs.writeFileSync(path.join(exec, '.codex', 'auth.json'), 'secret');
  uf.mark(exec, 'project1');
  rollout(exec, '01', 'rollout-a.jsonl');
  rollout(exec, '02', 'rollout-b.jsonl');
  rollout(exec, '02', 'notes.txt');

  // 跑着的时候：统计能从活目录读到，账号是记下的那个
  let roots = await uf.roots(HOME, CONF);
  assert.deepStrictEqual(roots.map(r => [path.relative(HOME, r.dir).split(path.sep).join('/'), r.slot]),
    [['.cache/vpsc-flow/job-a/executor-home/.codex/sessions', 'project1']]);

  assert.strictEqual(await uf.archive(exec, CONF), 2);
  const dest = path.join(uf.archiveRoot(CONF), 'project1');
  assert.deepStrictEqual(fs.readdirSync(dest).sort(), ['rollout-a.jsonl', 'rollout-b.jsonl']);
  assert.ok(fs.existsSync(path.join(exec, '.codex', 'auth.json')));
  assert.strictEqual(await uf.archive(exec, CONF), 0);

  fs.rmSync(path.join(HOME, '.cache'), { recursive: true, force: true });
  roots = await uf.roots(HOME, CONF);
  assert.deepStrictEqual(roots.map(r => r.slot), ['project1']);
});

test('没记账号的归到 default；账号名不合法也归 default；软链接不挪', { skip: process.platform === 'win32' && '建软链接要管理员权限' }, async () => {
  const HOME = tmp(), CONF = path.join(HOME, 'conf');
  const exec = path.join(HOME, 'h');
  rollout(exec, '01', 'rollout-x.jsonl');
  fs.symlinkSync('/etc/hostname', path.join(exec, '.codex', 'sessions', '2026', '12', '01', 'rollout-link.jsonl'));
  assert.strictEqual(await uf.archive(exec, CONF), 1);
  assert.deepStrictEqual(fs.readdirSync(path.join(uf.archiveRoot(CONF), 'default')), ['rollout-x.jsonl']);
  const exec2 = path.join(HOME, 'h2');
  rollout(exec2, '01', 'rollout-y.jsonl');
  fs.writeFileSync(path.join(exec2, uf.MARK), '../evil');
  assert.strictEqual(await uf.archive(exec2, CONF), 1);
  assert.ok(fs.existsSync(path.join(uf.archiveRoot(CONF), 'default', 'rollout-y.jsonl')));
});

test('归档超过 35 天的删掉', async () => {
  const HOME = tmp(), CONF = path.join(HOME, 'conf');
  const d = path.join(uf.archiveRoot(CONF), 'default');
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'rollout-old.jsonl'), '');
  fs.writeFileSync(path.join(d, 'rollout-new.jsonl'), '');
  const old = (Date.now() - 40 * 864e5) / 1000;
  fs.utimesSync(path.join(d, 'rollout-old.jsonl'), old, old);
  assert.strictEqual(await uf.prune(CONF), 1);
  assert.deepStrictEqual(fs.readdirSync(d), ['rollout-new.jsonl']);
});

test('同步版归档（看板会话目录过期删除用）结果和异步版一样', () => {
  const HOME = tmp(), CONF = path.join(HOME, 'conf');
  const exec = path.join(HOME, 'board', 'executor-home');
  fs.mkdirSync(exec, { recursive: true });
  uf.mark(exec, 'peojects2');
  rollout(exec, '03', 'rollout-s.jsonl');
  assert.strictEqual(uf.archiveSync(exec, CONF), 1);
  assert.ok(fs.existsSync(path.join(uf.archiveRoot(CONF), 'peojects2', 'rollout-s.jsonl')));
  assert.strictEqual(uf.archiveSync(exec, CONF), 0);
});
