'use strict';
const { gitRepo } = require('./git-fixture.js');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');
const settings = require('../../../local/node-config.js');
const write = (d, n, data) => { const f = path.join(d, n); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, data); };
function fakeExecutor() {
  const fs = require('fs'), path = require('path'), assert = require('assert/strict');
  const print = str => fs.writeSync(1, str + '\n');
  const id = path.basename(__filename, '.js'), args = process.argv.slice(2), json = e => print(JSON.stringify(e));
  if (args.includes('--version')) return print(id + ' 1.0');
  if (args.includes('status')) {
    if (id === 'claude') {
      assert.deepEqual(args, ['auth', 'status']);
      json({ loggedIn: true });
    }
    return;
  }
  assert.ok(!Object.keys(process.env).some(k => /^(VPSC_|PSMODULEPATH$|SSH_AUTH_SOCK$)/i.test(k)));
  const s = JSON.parse(fs.readFileSync('scenario.json'));
  const prompt = ['agy','claude'].includes(id) ? args[args.indexOf('-p') + 1] : args.at(-1);
  if (s.timeout) { setTimeout(() => {}, 60000); return; }
  if (s.error) { fs.writeSync(2, s.error + '\n'); process.exitCode = 1; return; }
  if (s.silent) return;
  if (s.absent) assert.ok(!fs.existsSync(s.absent), s.absent + ' 不该进副本');
  if (id === 'claude') {
    assert.equal(path.basename(process.env.CLAUDE_CONFIG_DIR), 'claude-node');
    if (s.claudeDir) {
      assert.equal(process.env.CLAUDE_CONFIG_DIR, s.claudeDir);
      fs.mkdirSync(s.claudeDir, { recursive: true });
      fs.writeFileSync(path.join(process.env.CLAUDE_CONFIG_DIR, 'settings.json'), '{}');
    }
    assert.ok(!args.includes('--dangerously-skip-permissions'));
    assert.ok(args.includes('--verbose') && args.includes('stream-json'));
    assert.equal(args[args.indexOf('--permission-mode') + 1], s.read ? 'plan' : 'acceptEdits');
    if (!s.read) {
      const i = args.indexOf('--allowedTools') + 1;
      assert.deepEqual(args.slice(i, i + 8), ['Read','Edit','Write','Glob','Grep','Bash(git status:*)','Bash(git diff:*)','Bash(node check.js)']);
    }
  }
  if (id === 'codex') assert.ok(args.includes('sandbox_mode="' + (process.platform === 'win32' ? 'danger-full-access' : s.read ? 'read-only' : 'workspace-write') + '"'));
  if (id === 'agy') {
    assert.ok(args.includes(s.read ? 'plan' : 'accept-edits'));
    assert.equal(args.includes('--dangerously-skip-permissions'), !s.read);
  }
  if (id === 'opencode') {
    assert.equal(JSON.parse(process.env.OPENCODE_CONFIG_CONTENT).permission.external_directory, 'deny');
    assert.ok(args.includes('run') && args.includes('json'));
    assert.equal(args.includes('plan'), Boolean(s.read));
    if (s.openStore) {
      assert.equal(fs.readFileSync(s.openStore, 'utf8'), 'desktop\n');
      fs.appendFileSync(s.openStore, 'session-1\n');
    }
  }
  if (!s.read) {
    if (s.inspect && !prompt.includes('请修好')) {
      assert.equal(fs.readFileSync('未跟踪', 'utf8'), 'untracked');
      assert.equal(fs.readFileSync('bank/tasks/一/答案/例.txt', 'utf8'), '原件');
      assert.ok(!fs.existsSync('ignore.txt'));
      fs.writeFileSync('bank/tasks/一/答案/例.txt', '改了');
      fs.writeFileSync('bank/tasks/一/答案/新', '新原件');
      fs.writeFileSync('.gitignore', 'ignore.txt\n');
      if (fs.existsSync('原名.txt')) fs.renameSync('原名.txt','中文名.txt');
      fs.writeFileSync('二进制.bin', Buffer.from([0,255,0,12]));
    }
    if (s.carry) assert.equal(fs.readFileSync('carry.txt','utf8'), '上一轮\n');
    fs.writeFileSync('output.txt', s.retry && !prompt.includes('请修好') ? '尚未修复' : '完成\r\n');
  }
  if (id === 'codex') {
    json({ type: 'thread.started', thread_id: 'session-1' });
    json({ type: 'item.completed', item: { type: 'agent_message', text: '执行完成' } });
    json({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 3 } });
  } else if (id === 'claude') {
    json({ type: 'system', subtype: 'init', session_id: 'session-1' });
    json({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read' }] } });
    json({ type: 'result', is_error: false, result: '执行完成', usage: { input_tokens: 10, output_tokens: 3 } });
  } else if (id === 'opencode') {
    json({ type: 'step_start', sessionID: 'session-1' });
    json({ type: 'text', part: { type: 'text', text: '执行完成' } });
    json({ type: 'step_finish', part: { tokens: { input: 10, output: 3 } } });
  } else print('执行完成');
}
function fixture(t) {
  const temp = fs.realpathSync.native(fs.mkdtempSync(path.join(process.platform === 'win32' ? os.homedir() : os.tmpdir(), 'board7-')));
  const dir = path.join(temp,'配置'), root = path.join(temp, '中文项目');
  fs.mkdirSync(dir); fs.mkdirSync(root);
  t.after(() => fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 }));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore','pipe','pipe'] }).trimEnd();
  gitRepo(root, {
    '.gitignore': 'bank/\nignore.txt\n', '原名.txt': '字节原样\r\n',
    'check.js': "if (require('fs').readFileSync('output.txt','utf8') !== '完成\\r\\n') process.exitCode=1;",
    'scenario.json': '{}',
  }, { message: '基线', name: '节点测试', localAuthor: true, autocrlf: false });
  write(root,'未跟踪','untracked'); write(root,'bank/tasks/一/答案/例.txt','原件'); write(root,'ignore.txt','忽略');
  const executors = {};
  for (const id of settings.ids) {
    const bin = path.join(temp, id + '.js');
    fs.writeFileSync(bin, '(' + fakeExecutor.toString() + ')()');
    executors[id] = { bin };
  }
  const project = { id: 'demo', label: '项目', path: root, verify: ['node check.js'], copyIgnored: ['bank/tasks/*/答案/**'], copyUntracked: true, executors: settings.ids };
  const config = { name: 'home-pc', enabled: true, concurrency: 2, projects: [project], executors };
  settings.save(dir, config);
  const spec = { v: 1, id: 'unit', attempt: 1, project: 'demo', mode: 'write', verify: 'node check.js', retries: 1,
    executor: 'codex', prompt: '本机工作', account: '', model: '', effort: '', title: '测试', subdir: '', timeouts: { runMs: 15000, verifyMs: 15000 } };
  return { dir, root, temp, project, config, spec, git, scenario: obj => write(root, 'scenario.json', JSON.stringify(obj)) };
}
module.exports = { fixture, write };
