'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { watch } = require('../agy-progress.js');
const { execute } = require('../../local/node-executor.js');

function tmpHome(t) {
  const base = process.platform === 'win32' ? os.homedir() : os.tmpdir();
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(base, 'agyprog-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}
const logFile = (home, id, top = 'antigravity') => path.join(home, '.gemini', top, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');
const line = (o) => JSON.stringify(o) + '\n';
const user = (text) => line({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\n' + text + '\n</USER_REQUEST>' });
const say = (text) => line({ source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: text, thinking: '不该读到的思考' });
const cmd = () => line({ source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'Created At: x\nCompleted At: y\nCommand exited with code 0.\n\nCommand output' });
function put(f, text, append = false) {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  (append ? fs.appendFileSync : fs.writeFileSync)(f, text);
}

test('反重力中途进度：只读本单那份 transcript，说明当中途回答、命令计数，半行等下次读全', async (t) => {
  const home = tmpHome(t);
  const prompt = '节点补齐第 2 批：按验收文档做完七项\n细节……';
  // 旧会话（开工前写的）和别的会话（提示对不上）都不读
  const old = logFile(home, 'old');
  put(old, user(prompt) + say('旧的说明'));
  const past = (Date.now() - 600e3) / 1000;
  fs.utimesSync(old, past, past);
  put(logFile(home, 'other', 'antigravity-cli'), user('用户自己问的别的事') + say('别的会话的说明'));
  const said = [];
  let cmds = 0;
  const w = watch({ homes: [home], since: Date.now(), prompt, every: 1e9, onSay: (s) => said.push(s), onCmd: () => cmds++ });
  t.after(() => w.stop());
  w.tick();
  assert.deepEqual(said, []);
  const mine = logFile(home, 'mine');
  put(mine, user(prompt) + say('先看验收文档') + cmd());
  w.tick();
  assert.deepEqual(said, ['先看验收文档']);
  assert.equal(cmds, 1);
  assert.equal(w.file, mine);
  const next = say('正在跑 npm test');
  put(mine, next.slice(0, 20), true);
  w.tick();
  assert.deepEqual(said, ['先看验收文档'], '半行不处理');
  put(mine, next.slice(20) + cmd() + 'not json\n', true);
  w.stop();
  assert.deepEqual(said, ['先看验收文档', '正在跑 npm test']);
  assert.equal(cmds, 2);
  assert.ok(!said.some((s) => s.includes('思考') || s.includes('别的会话') || s.includes('旧的')));
});

test('反重力中途进度：transcript 有任何新内容（含工具调用、半行）都算活动，给看门狗续命；没新内容不算', async (t) => {
  const home = tmpHome(t);
  const prompt = '第 8a 批：检查点\n细节……';
  let acts = 0;
  const w = watch({ homes: [home], since: Date.now(), prompt, every: 1e9, onActivity: () => acts++ });
  t.after(() => w.stop());
  w.tick();
  assert.equal(acts, 0, '还没找到本单 transcript');
  const mine = logFile(home, 'mine');
  put(mine, user(prompt));
  w.tick();
  assert.equal(acts, 1, '找到本单那份算一次');
  w.tick();
  assert.equal(acts, 1, '没新内容不算');
  put(mine, line({ source: 'MODEL', type: 'CODE_ACTION', status: 'DONE', content: 'edit remote/flow.js' }), true);
  w.tick();
  assert.equal(acts, 2, '改文件这类不出说明的步骤也算');
  put(mine, '{"half', true);
  w.tick();
  assert.equal(acts, 3, '半行也算有进展');
});

test('反重力中途进度：链出 HOME 的文件、路径上有链接的都不读；HOME 不存在也不报错', async (t) => {
  const home = tmpHome(t);
  const outside = tmpHome(t);
  const prompt = '做个小改动';
  const secret = path.join(outside, 'host-file.jsonl');
  put(secret, user(prompt) + say('宿主文件内容'));
  fs.mkdirSync(path.dirname(logFile(home, 'a')), { recursive: true });
  let linked = true;
  try { fs.symlinkSync(secret, logFile(home, 'a'), 'file'); } catch { linked = false; }
  try { fs.symlinkSync(path.join(outside), path.join(home, '.gemini', 'antigravity', 'brain', 'b'), process.platform === 'win32' ? 'junction' : 'dir'); } catch { linked = false; }
  put(path.join(outside, '.system_generated', 'logs', 'transcript.jsonl'), user(prompt) + say('链出去的目录'));
  const said = [];
  const w = watch({ homes: [home, path.join(home, 'nope'), 'relative/path', null], since: Date.now() - 1000, prompt, every: 1e9, onSay: (s) => said.push(s) });
  w.tick();
  w.stop();
  assert.deepEqual(said, []);
  if (!linked) t.diagnostic('这台机器建不了链接，只验证了不报错');
});

test('节点上跑反重力：中途说明按 answer 事件发出、命令数进日志，收尾仍以标准输出为准', async (t) => {
  const home = tmpHome(t);
  const events = [];
  const state = {};
  const prompt = '把 app.js 改成导出 2';
  await execute({
    spec: { executor: 'agy', mode: 'write', timeouts: { runMs: 60000 } }, prompt,
    config: { executors: { agy: { bin: process.execPath } } }, state, emit: (e) => events.push(e), owner: home, dir: home,
    vars: { HOME: home, USERPROFILE: home }, // 不能落到真用户的 HOME 里
    launch: async (_bin, _args, opts) => {
      assert.equal(opts.env.HOME, home);
      const f = logFile(home, 'job');
      put(f, user(prompt) + say('在改 app.js') + cmd());
      await new Promise((r) => setTimeout(r, 50));
      return { code: 0, stdout: Buffer.from('改好了') };
    },
  });
  const answers = events.filter((e) => e.kind === 'answer').map((e) => e.text);
  assert.deepEqual(answers, ['在改 app.js', '改好了']);
  assert.equal(state.answer, '改好了');
  assert.equal(state.out.cmds, 1);
});

const denied = (cmdLine) => line({ source: 'MODEL', type: 'GENERIC', status: 'ERROR', error: `permission check failed for unsandboxed "${cmdLine}": user denied permission to run command:\n${cmdLine}\nDo not attempt to circumvent this denial` });

test('反重力命令被拦：拦下后又开口算接着做了；停在被拦就标 denied', async (t) => {
  const home = tmpHome(t);
  const prompt = '分析项目里还有哪些待办';
  const w = watch({ homes: [home], since: Date.now(), prompt, every: 1e9 });
  t.after(() => w.stop());
  const f = logFile(home, 'deny', 'antigravity-cli');
  put(f, user(prompt) + say('我先看目录结构') + denied('Get-ChildItem -Force; git log -n 10'));
  w.tick();
  assert.equal(w.denied, true, '停在被拦');
  put(f, say('改用读文件的办法：README 里列了三项待办'), true);
  w.tick();
  assert.equal(w.denied, false, '拦下之后又开口，算接着做了');
  put(f, denied('git status'), true);
  w.stop();
  assert.equal(w.denied, true);
});

test('节点上跑反重力：命令被拦后整轮作废（只剩开头那句），按失败报、不当完成', async (t) => {
  const { DENIED_MSG } = require('../agy-progress.js');
  const home = tmpHome(t);
  const prompt = '分析项目里还有哪些待办';
  const state = {};
  await assert.rejects(execute({
    spec: { executor: 'agy', mode: 'read', timeouts: { runMs: 60000 } }, prompt,
    config: { executors: { agy: { bin: process.execPath } } }, state, emit: () => {}, owner: home, dir: home,
    vars: { HOME: home, USERPROFILE: home },
    launch: async () => {
      put(logFile(home, 'job'), user(prompt) + say('我先查看当前项目目录结构') + denied('Get-ChildItem -Force'));
      await new Promise((r) => setTimeout(r, 50));
      return { code: 0, stdout: Buffer.from('我先查看当前项目目录结构') };
    },
  }), (e) => e.message === DENIED_MSG);
  assert.ok(!DENIED_MSG.includes('Get-ChildItem'), '说法里不带命令原文');
});

// 12-16 实测格式（agy 1.5.32，只读单 --mode plan）：多数 PLANNER_RESPONSE 没有 content，只有 thinking + tool_calls，
// 参数值是 JSON 编码过的字符串；只读单一条命令都不跑。以前只认说明和「Command exited」，界面十几分钟一点动静都没有。
const calls = (...tc) => line({ source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', thinking: '不该读到的思考', tool_calls: tc });
const readCall = (p) => ({ name: 'read_file', args: { Path: JSON.stringify(p) } });
const readOut = () => line({ source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'Created At: x\nCompleted At: y\nShowing lines 1-70 of 70\n1: <!doctype html>' });

test('反重力最近一步：只有 tool_calls 的步骤也算（读文件、派子任务），参数是 JSON 串也取得出文件名', async (t) => {
  const home = tmpHome(t);
  const prompt = '# 回环前端审查（只读）\n范围……';
  const steps = [];
  let cmds = 0, said = 0;
  const w = watch({ homes: [home], since: Date.now(), prompt, every: 1e9, onStep: (s) => steps.push(...s), onCmd: () => cmds++, onSay: () => said++ });
  t.after(() => w.stop());
  put(logFile(home, 'mine', 'antigravity-cli'), user('/plan ' + prompt) + calls(readCall('C:\\Users\\某人\\work\\docs\\review.md'), readCall('C:\\Users\\某人\\work\\local\\public\\index.html')) + readOut()
    + calls({ name: 'invoke_subagent', args: { Prompt: '"审查 loop-code.js"' } }) + say('正在并行审查各模块代码，等各路结果汇总'));
  w.tick();
  assert.deepEqual(steps.map((s) => s.step), ['读 review.md', '读 index.html', '派子任务', '正在并行审查各模块代码，等各路结果汇总']);
  assert.equal(steps.filter((s) => s.tool).length, 3);
  assert.equal(cmds, 0, '读文件不算命令');
  assert.equal(said, 1);
  assert.ok(!steps.some((s) => s.step.includes('某人') || s.step.includes('思考')));
});

test('节点上跑反重力：开跑先报「看不到过程」，读到 transcript 后按 act 事件报最近一步和工具次数', async (t) => {
  const home = tmpHome(t);
  const events = [];
  const prompt = '审查 app.js（只读）';
  await execute({
    spec: { executor: 'agy', mode: 'read', timeouts: { runMs: 60000 } }, prompt,
    config: { executors: { agy: { bin: process.execPath } } }, state: {}, emit: (e) => events.push(e), owner: home, dir: home,
    vars: { HOME: home, USERPROFILE: home },
    launch: async () => {
      put(logFile(home, 'job'), user(prompt) + calls(readCall('/w/app.js'), readCall('/w/lib/util.js')) + say('看完了：app.js 没问题'));
      return { code: 0, stdout: Buffer.from('看完了：app.js 没问题') };
    },
  });
  const acts = events.filter((e) => e.kind === 'act').map((e) => e.act);
  assert.equal(acts[0].blind, true, '开跑时还没读到 transcript：界面说跑完才一次性交回');
  assert.equal(acts[0].alive, true);
  const last = acts.at(-1);
  assert.equal(last.step, '看完了：app.js 没问题');
  assert.equal(last.tools, 2);
  assert.equal(last.blind, undefined, '读到了就不算看不到');
  assert.equal(last.alive, false, '收尾那条报进程已结束');
  assert.ok(Number.isSafeInteger(last.stepAgo) && Number.isSafeInteger(last.quietMs));
});

test('节点执行：安静超过一分钟就量进程树 CPU，涨了报 busy、没涨报不忙；有新输出就重新量', async (t) => {
  const { execute: run } = require('../../local/node-executor.js');
  let clock = 1e6, cpu = 100;
  const events = [];
  const realSetInterval = global.setInterval;
  let tickFn;
  global.setInterval = (fn, ms) => { if (ms === 30000) { tickFn = fn; return { unref() {} }; } return realSetInterval(fn, ms); };
  t.after(() => { global.setInterval = realSetInterval; });
  await run({
    spec: { executor: 'codex', mode: 'read', timeouts: { runMs: 60000 } }, prompt: 'x', dir: os.tmpdir(),
    config: { executors: { codex: { bin: process.execPath } } }, state: {}, emit: (e) => events.push(e),
    now: () => clock, treeCpu: async (pid) => (pid === 4321 ? cpu : null),
    launch: async (_bin, _args, opts) => {
      opts.onSpawn(4321);
      opts.line(JSON.stringify({ type: 'item.started', item: { id: 'c', type: 'command_execution', command: 'npm test' } }));
      clock += 70e3; await tickFn(); // 第一次只记基数
      clock += 30e3; cpu = 180; await tickFn();
      const busy = events.filter((e) => e.kind === 'act').at(-1).act;
      assert.equal(busy.busy, true);
      assert.equal(busy.step, '跑 npm test');
      assert.equal(busy.stepAgo, 100e3);
      clock += 30e3; await tickFn();
      assert.equal(events.filter((e) => e.kind === 'act').at(-1).act.busy, false, 'CPU 没涨');
      opts.activity(); // 有新输出：重新量
      clock += 30e3; await tickFn();
      assert.equal(events.filter((e) => e.kind === 'act').at(-1).act.busy, undefined);
      opts.line(JSON.stringify({ type: 'item.completed', item: { id: 'm', type: 'agent_message', text: '测试都过了' } }));
      return { code: 0, stdout: Buffer.from('') };
    },
  });
  assert.equal(events.filter((e) => e.kind === 'act').at(-1).act.step, '测试都过了');
});
