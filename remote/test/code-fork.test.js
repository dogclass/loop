'use strict';
// UX-C ① 从此处分叉的底层（remote/code-fork.js）：Claude 会话文件截断、独立副本带回、终端新增读取
const test = require('node:test');
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const fork = require('../code-fork.js');

function mkTemp(t) {
  const base = process.env.VPSC_TEST_TMP || os.tmpdir();
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(base, 'vpsc-code-fork-')));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 }));
  return dir;
}
const line = (o) => JSON.stringify(o);
const user = (sid, content, extra = {}) => ({ type: 'user', sessionId: sid, message: { role: 'user', content }, ...extra });
const said = (sid, text) => ({ type: 'assistant', sessionId: sid, message: { role: 'assistant', content: [{ type: 'text', text }] } });

test('哪些行算「你发的一句」：工具结果、中断提示、旁支、压缩摘要都不算', () => {
  assert.equal(fork.promptText(user('s', '问一')), '问一');
  assert.equal(fork.promptText(user('s', [{ type: 'text', text: '问二' }, { type: 'image' }])), '问二');
  assert.equal(fork.promptText(user('s', [{ type: 'tool_result', content: 'x' }])), null);
  assert.equal(fork.promptText(user('s', '[Request interrupted by user]')), null);
  assert.equal(fork.promptText(user('s', '旁支', { isSidechain: true })), null);
  assert.equal(fork.promptText(user('s', '摘要', { isCompactSummary: true })), null);
  assert.equal(fork.promptText(said('s', '答')), null);
  // 发出去的前面可能带接续上下文：界面文字开头 120 字包含在里面就算对上
  assert.equal(fork.aligned(['〔接手〕……\n\n第一问', '第二问'], ['第一问', '第二问']), true);
  assert.equal(fork.aligned(['第一问'], ['第一问', '第二问']), false);
  assert.equal(fork.aligned(['第一问', '别的'], ['第一问', '第二问']), false);
  assert.equal(fork.aligned([], []), false);
});

test('Claude 会话文件截断：留到第 k 轮（含工具调用和结果）、换会话号、只认这个会话号的行、坏行丢掉；对不上不写', async (t) => {
  const home = mkTemp(t);
  const cwd = path.join(home, 'proj 中文');
  const dir = path.join(home, '.claude-acc2', 'projects', fork.mangle(cwd));
  fs.mkdirSync(dir, { recursive: true });
  const sid = 'old-sid';
  const rows = [
    line(user(sid, '第一问')),
    line({ type: 'assistant', sessionId: sid, message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash', input: {} }] } }),
    line(user(sid, [{ type: 'tool_result', content: 'ok' }])),
    '{坏行',
    line(user('other-sid', '别的会话混进来的')),
    line(said(sid, '答一')),
    line(user(sid, '第二问')),
    line(said(sid, '答二')),
    line(user(sid, '第三问')),
  ];
  fs.writeFileSync(path.join(dir, sid + '.jsonl'), rows.join('\n') + '\n');
  assert.equal(fork.findClaudeLog({ home, slot: 'acc2', cwd, sid }), path.join(dir, sid + '.jsonl'));
  assert.equal(fork.findClaudeLog({ home, slot: 'acc2', cwd, sid: '../x' }), '');

  const r = await fork.forkClaudeLog({ home, slot: 'acc2', cwd, sid, texts: ['第一问', '第二问', '第三问'], keep: 2 });
  assert.equal(r.ok, true);
  assert.notEqual(r.sid, sid);
  const out = fs.readFileSync(r.file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const kind = (c) => (typeof c === 'string' ? c : c[0].text || c[0].type);
  assert.deepEqual(out.map((x) => kind(x.message.content)), ['第一问', 'tool_use', 'tool_result', '答一', '第二问', '答二']);
  assert.ok(out.every((x) => x.sessionId === r.sid));
  // 最后一轮：整份
  const all = await fork.forkClaudeLog({ home, slot: 'acc2', cwd, sid, texts: ['第一问', '第二问', '第三问'], keep: 3 });
  assert.equal(all.rows, 7);
  // 换到副本目录：行里的 cwd 跟着换、文件放到副本的目录名下
  const newCwd = path.join(home, 'fork');
  fs.appendFileSync(path.join(dir, sid + '.jsonl'), '');
  const moved = await fork.forkClaudeLog({ home, slot: 'acc2', cwd, sid, texts: ['第一问', '第二问', '第三问'], keep: 1, newCwd });
  assert.equal(path.dirname(moved.file), path.join(home, '.claude-acc2', 'projects', fork.mangle(newCwd)));

  const before = fs.readdirSync(dir).length;
  for (const bad of [
    { texts: ['第一问', '终端里另聊的', '第三问'], keep: 1 },
    { texts: ['第一问'], keep: 2 },
    { texts: ['第一问', '第二问', '第三问', '第四问'], keep: 1 },
  ]) assert.equal((await fork.forkClaudeLog({ home, slot: 'acc2', cwd, sid, ...bad })).ok, false);
  assert.equal(fs.readdirSync(dir).length, before);
  assert.match((await fork.forkClaudeLog({ home, slot: 'default', cwd, sid, texts: ['第一问'], keep: 1 })).reason, /找不到/);
});

test('终端新增读取：从 offset 起、只收这个会话号的、工具调用记名字；offset 越界从头读', async (t) => {
  const dir = mkTemp(t);
  const file = path.join(dir, 's.jsonl');
  fs.writeFileSync(file, line(user('s', '旧的')) + '\n');
  const off = fs.statSync(file).size;
  fs.appendFileSync(file, [line(user('s', '新问')), line({ type: 'assistant', sessionId: 's', message: { content: [{ type: 'text', text: '新答' }, { type: 'tool_use', name: 'Edit' }] } }),
    line(user('s', '子代理', { isSidechain: true })), line(user('x', '别的会话'))].join('\n') + '\n' + line(user('s', '写了一半')));
  const r = await fork.readClaudeTail({ file, sid: 's', offset: off });
  assert.deepEqual(r.rows.map((x) => x.role + ':' + x.text), ['user:新问', 'assistant:新答', 'tool:Edit']);
  assert.ok(r.offset < r.size, '没写完的最后一行留到下次');
  assert.equal((await fork.readClaudeTail({ file, sid: 's', offset: 1e9 })).rows[0].text, '旧的');
});

test('独立副本：带回前整体检查，原目录同一处改过就一个都不写并列出文件；引用复制只复制要的轮', async (t) => {
  const root = mkTemp(t);
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  const git = (...a) => cp.execFileSync('git', a, { cwd: repo }).toString().trim();
  git('init', '-q'); git('config', 'user.name', 't'); git('config', 'user.email', 't@e.x'); git('config', 'core.autocrlf', 'false');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n'); fs.writeFileSync(path.join(repo, 'b.txt'), 'two\n');
  git('add', '.'); git('commit', '-qm', 'init');
  const head = git('rev-parse', 'HEAD');
  const dest = fork.forkDir(path.join(root, 'data'), 'cs' + 'abcdef123456');
  await assert.rejects(fork.addWorktree({ cwd: repo, commit: 'HEAD', dest }), /快照/);
  const wt = await fork.addWorktree({ cwd: repo, commit: head, dest });
  fs.writeFileSync(path.join(wt.cwd, 'a.txt'), 'one from fork\n');
  fs.writeFileSync(path.join(wt.cwd, 'new.txt'), 'new\n');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one changed here\n');
  const bad = await fork.bringBack({ forkCwd: wt.cwd, baseCommit: head, cwd: repo });
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.conflicts, ['a.txt']);
  assert.equal(fs.existsSync(path.join(repo, 'new.txt')), false, '有冲突时一个都不写');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
  const ok = await fork.bringBack({ forkCwd: wt.cwd, baseCommit: head, cwd: repo });
  assert.equal(ok.ok, true);
  assert.equal(fs.readFileSync(path.join(repo, 'new.txt'), 'utf8'), 'new\n');
  await fork.removeWorktree({ cwd: repo, dest });
  assert.equal(fs.existsSync(dest), false);
  assert.throws(() => fork.forkDir(root, '../x'), /副本编号无效/);

  for (const tag of ['base', 't1-start', 't1-end', 't2-start', 't2-end']) git('update-ref', `refs/vpsc/code/csold000000/${tag}`, head);
  assert.equal(await fork.copyRefs({ cwd: repo, from: 'csold000000', to: 'csnew000000', turns: [1] }), 3);
  assert.deepEqual(git('for-each-ref', '--format=%(refname:short)', 'refs/vpsc/code/csnew000000/').split('\n').map((x) => x.split('/').pop()).sort(), ['base', 't1-end', 't1-start']);
});
