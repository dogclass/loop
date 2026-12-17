'use strict';
// 只替换宿主进程边界。git 快照、diff、用量、台账、重试与清理均走实际 flow。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const cp = require('node:child_process');
const { promisify } = require('node:util');
const { PassThrough } = require('node:stream');
const { EventEmitter } = require('node:events');

function fixture(t, scenario, hooks = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vps-protocol-')), conf = path.join(home, 'conf'), cwd = path.join(home, 'repo');
  const bin = path.join(home, '.local/bin');
  fs.mkdirSync(bin, { recursive: true }); fs.writeFileSync(path.join(bin, 'cursor-agent'), '');
  fs.writeFileSync(path.join(bin, 'opencode'), '');
  fs.mkdirSync(cwd);
  if (hooks.project) hooks.project(cwd);
  else fs.writeFileSync(path.join(cwd, 'text'), 'before\n');
  const states = [], prompts = [];
  let round = 0, release;
  const exec = promisify(cp.execFile);
  const sandboxGit = cmd => path.basename(cmd) === 'git';
  const argsOf = args => args.slice(args.indexOf('--chdir') + 3);
  const work = args => args[args.findIndex((a, i) => a === '/work' && ['--bind','--ro-bind'].includes(args[i-2])) - 1];
  async function execute(cmd, args, opts) {
    if (cmd === 'git') return exec(cmd, args, opts);
    if (sandboxGit(cmd)) return { stdout: args.includes('--cached') ? 'text\0' : '', stderr: '' };
    assert.equal(path.basename(cmd), 'bwrap');
    const [program, ...rest] = argsOf(args);
    if (program === '/bin/true') return { stdout: '', stderr: '' };
    assert.ok(sandboxGit(program));
    const wt = work(args), i = args.indexOf('/work/.git');
    const meta = i === -1 ? path.join(wt, '.git') : args[i - 1];
    const argv = rest.map(a => a === '--output=.git/flow.patch' ? '--output=' + path.join(meta, 'flow.patch') : a === '/carry.patch' ? args[args.indexOf(a) - 1] : a);
    const index = args.indexOf('GIT_INDEX_FILE');
    const gitEnv = index >= 0 ? { GIT_INDEX_FILE: path.join(meta, path.basename(args[index+1])) } : {};
    return exec('git', argv, { cwd: wt, encoding: opts.encoding === null ? null : 'utf8', env: { ...opts.env, HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_DIR: meta, GIT_WORK_TREE: wt, ...gitEnv } });
  }
  const child = { execFile(cmd, args, opts, cb) { execute(cmd, args, opts).then(r => cb(null, r), cb); },
    spawn(cmd, args, opts) {
      const proc = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill() {} });
      setImmediate(async () => {
        if (sandboxGit(cmd)) { proc.stdout.write(cwd); return proc.emit('close', 0); }
        const wt = work(args), [program, ...rest] = argsOf(args);
        if (sandboxGit(program) && rest.includes('cat-file')) {
          execute(cmd, args, { ...opts, encoding: null }).then(r => { proc.stdout.write(r.stdout); proc.emit('close', 0); }, () => proc.emit('close', 1));
          return;
        }
        if (rest.includes('models')) { proc.stdout.write('deepseek/deepseek-flash\nopencode/a-free\nopencode/b-free\n'); return proc.emit('close', 0); }
        if (rest.includes('--list-models')) { proc.stdout.write('standard\nmini\n'); return proc.emit('close', 0); }
        if (hooks.hold?.(proc, rest.includes('--copy-project') ? 'copy' : program === '/bin/bash' && !round ? 'base' : '')) return;
        if (rest.includes('--copy-project')) fs.copyFileSync(path.join(cwd, 'text'), path.join(wt, 'text'));
        else if (program === '/bin/bash' && hooks.verify) {
          const result = await hooks.verify(wt, round);
          proc.stdout.write(result.out || ''); return proc.emit('close', result.code);
        } else if (program === '/bin/bash' && scenario === '验收私密' && round) {
          proc.stdout.write('failure from contact' + '@' + 'example.invalid'); return proc.emit('close', 1);
        } else if (program === '/bin/bash') return proc.emit('close', (scenario === '两次返工' && round <= 2 || ['retry','cascade'].includes(scenario) && round === 1) ? 1 : 0);
        else {
          assert.equal(program, '/opt/executor/tool');
          round++; prompts.push(rest.at(-1));
          proc.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input: round * 10, output: round, cached_input_tokens: round } }) + '\n');
          if (scenario === '余额不足后失败') {
            proc.stderr.write(round === 1 ? 'Insufficient Balance' : '任务失败');
            return proc.emit('close', 1);
          }
          if (scenario === '换模型' && round <= 2 || scenario === '备用' && round === 1) {
            proc.stderr.write(scenario === '备用' ? 'model unavailable' : round === 1 ? 'Insufficient Balance' : 'rate limit 429');
            return proc.emit('close', 1);
          }
          if (scenario === 'cancel') { release = () => proc.emit('close', 143); return; }
          if (hooks.execute) await hooks.execute(wt, round);
          else if (scenario !== 'read') fs.writeFileSync(path.join(wt, 'text'), scenario === '改回锁定文件' && round > 1 ? 'before\n' : 'after\n');
          if (scenario === '上游报文') {
            const detail = 'fixture-private-provider-response';
            fs.writeFileSync(path.join(wt, 'text'), Buffer.from('\0' + detail));
            proc.stderr.write('401 Unauthorized\n' + detail); return proc.emit('close', 1);
          }
          if (scenario === '隔离启动失败') {
            proc.stderr.write('bwrap: fixture-isolation-detail\nfixture-private-stderr');
            return proc.emit('close', 1);
          }
          if (scenario === '结构化报文') {
            const body = 'fixture-response-body-field';
            fs.writeFileSync(path.join(wt, 'text'), body);
            proc.stdout.write(JSON.stringify({ type: 'error', error: { data: { statusCode: 401, message: 'unauthorized', responseBody: body } } }) + '\n');
            return proc.emit('close', 1);
          }
          if (scenario === 'partial') { proc.stderr.write('fixture stop'); return proc.emit('close', 1); }
          proc.stdout.write('{"type":"result","result":"完成"}\n');
        }
        proc.emit('close', 0);
      });
      return proc;
    } };
  const file = require.resolve('../../flow.js'), load = require('node:module').createRequire(file), mod = { exports: {} };
  vm.compileFunction(fs.readFileSync(file, 'utf8'), ['require','module','__dirname','__filename'])(
    id => id === 'child_process' ? child : hooks.modules?.[id] || load(id), mod, path.dirname(file), file);
  const f = mod.exports({ HOME: home, CONF_DIR: conf }, { noTimers: true, offlineExecutors: true });
  // endedAt 先于最终用量记录。等真实的追加写完成后，才能清理这个测试的目录。
  let settled;
  const finished = new Promise(resolve => { settled = resolve; });
  const recorded = new Set(), record = f.usage.record;
  t.mock.method(f.usage, 'record', async row => {
    await record(row);
    if (row.kind === 'job') { recorded.add(row.id); settled(); }
  });
  const list = f._t.jobs(), push = list.push;
  list.push = function (j) {
    let status = j.status;
    if (!list.length) {
      states.push(status);
      Object.defineProperty(j, 'status', { enumerable: true, get: () => status, set(next) {
        if (next !== status) states.push(next); status = next;
      } });
      if (scenario === 'cascade') {
        j.pick.level = 'light'; j.cascade = { target: 'mid', upgrades: 0 };
      }
    }
    return push.call(this, j);
  };
  t.after(() => { f._t.saveNow(); fs.rmSync(home, { recursive: true, force: true }); });
  const post = (route, b) => f.handle('/flow/' + route, 'POST', new URLSearchParams(), () => b, 'console');
  return { f, states, prompts, cwd, conf, post, list, recorded, finished, cancel: async id => { if (release) { await post('action', { id, action: 'cancel' }); release(); } } };
}
module.exports = { fixture };
