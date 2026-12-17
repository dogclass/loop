'use strict';
// 反重力只读单（plan 模式拦命令）：提示后面附副本的文件清单，命令照旧不放；被拦收工的说法能被报错分类认出来。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { note, listFiles } = require('../agy-readonly.js');
const { execute } = require('../../local/node-executor.js');
const { classify } = require('../flow-classify.js');
const { DENIED_MSG } = require('../agy-progress.js');

function tmp(t) {
  const base = process.platform === 'win32' ? os.homedir() : os.tmpdir();
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(base, 'agyro-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}
function put(root, rel, text = 'x') {
  const f = path.join(root, ...rel.split('/'));
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, text);
}
// 取 -p 后面那个参数（交给反重力的提示）
const promptArg = (args) => args[args.indexOf('-p') + 1];

test('文件清单：相对路径、按扩展名计数，.git 不列，node_modules 只写一行', (t) => {
  const root = tmp(t);
  for (const f of ['a.html', 'b.html', 'docs/c.html', 'docs/readme.md', 'src/app.js', 'Makefile', '.git/config', 'node_modules/x/index.js']) put(root, f);
  const { files, folded, more } = listFiles(root);
  assert.deepEqual(files, ['Makefile', 'a.html', 'b.html', 'docs/c.html', 'docs/readme.md', 'src/app.js']);
  assert.deepEqual(folded, ['node_modules/']);
  assert.equal(more, false);
  const n = note(root, '这个文件夹里有几个 .html 文件？');
  assert.match(n, /只读单说明/);
  assert.match(n, /不要调用 run_command/);
  assert.match(n, /read_file/);
  assert.match(n, /共有 6 个文件/);
  assert.match(n, /\.html 3 个/);
  assert.match(n, /node_modules\//);
  assert.match(n, /\ndocs\/c\.html\n/);
  assert.ok(!n.includes('.git/config'));
  assert.ok(!n.includes('index.js'), '依赖目录不展开');
});

test('文件清单：不跟随链接；太多时只数到上限；提示很长时清单让位但总数还在', (t) => {
  const root = tmp(t), outside = tmp(t);
  put(outside, 'secret.txt');
  put(root, 'one.txt');
  let linked = true;
  try { fs.symlinkSync(outside, path.join(root, 'link'), 'junction'); } catch { linked = false; }
  const { files } = listFiles(root);
  assert.ok(!files.some((f) => f.includes('secret.txt')), '链出去的目录不展开');
  if (!linked) t.diagnostic('这台机器建不了链接，只验证了普通文件');

  for (let i = 0; i < 30; i++) put(root, `p/f${String(i).padStart(2, '0')}.html`);
  const capped = listFiles(root, { maxScan: 10 });
  assert.equal(capped.files.length, 10);
  assert.equal(capped.more, true);
  assert.match(note(root, '', { maxScan: 10 }), /至少 10 个文件/);

  const long = note(root, 'x'.repeat(19500));
  assert.match(long, /\.html 30 个/, '清单放不下时，按扩展名的数量照样给');
  assert.ok(!long.includes('p/f29.html'));
  assert.ok(long.length < 1500);
  const short = note(root, '问题');
  assert.ok(short.includes('p/f29.html'));
});

test('目录读不到或没给：只给说明，不报错', () => {
  assert.match(note(undefined, 'q'), /没有读到文件/);
  assert.match(note(path.join(os.tmpdir(), 'agyro-不存在-' + Date.now()), 'q'), /不要调用 run_command/);
});

test('节点上跑反重力只读单：仍是 plan 模式，提示末尾附上副本的文件清单；写单、Codex 只读单不附', async (t) => {
  const home = tmp(t), work = tmp(t);
  for (const f of ['index.html', 'about.html', 'app.js']) put(work, f);
  const prompt = '这个文件夹里有几个 .html 文件？只回答数字，不要改任何文件';
  const run = async (spec) => {
    let seen;
    await execute({ // Codex 的输出要 JSON 行，这里只看参数，收尾报「没有回复」不管

      spec: { timeouts: { runMs: 60000 }, ...spec }, prompt, cwd: work, project: { verify: [] },
      config: { executors: { [spec.executor]: { bin: process.execPath } } }, state: {}, emit: () => {}, owner: home, dir: home,
      vars: { HOME: home, USERPROFILE: home },
      launch: async (_bin, args) => { seen = args; return { code: 0, stdout: Buffer.from('2') }; },
    }).catch((e) => { if (spec.executor === 'agy') throw e; });
    return seen;
  };
  const read = await run({ executor: 'agy', mode: 'read' });
  assert.deepEqual(read.slice(0, 2), ['--mode', 'plan'], '只读仍靠 plan 拦命令');
  assert.ok(!read.includes('--dangerously-skip-permissions'));
  const p = promptArg(read);
  assert.ok(p.startsWith(prompt), '原提示在前（中途进度按开头找 transcript）');
  assert.match(p, /共有 3 个文件/);
  assert.match(p, /\.html 2 个/);
  assert.match(p, /\nabout\.html\n/);

  const write = await run({ executor: 'agy', mode: 'write' });
  assert.equal(promptArg(write), prompt);
  const codex = await run({ executor: 'codex', mode: 'read' });
  assert.equal(codex.at(-1), prompt);
});

test('被拦收工的说法（新旧两版）认成执行者自己的问题，不记「没认出的报错」，也不当额度 / 网络', () => {
  assert.equal(classify(DENIED_MSG, { executor: 'agy' }), 'executor');
  assert.equal(classify('节点 local-pc：' + DENIED_MSG, { executor: 'agy' }), 'executor');
  assert.ok(!/档位/.test(DENIED_MSG), '被拦收工跟档位无关，不再建议调高档位');
  assert.equal(classify('随便一个没见过的报错', { executor: 'agy' }), '');
});
