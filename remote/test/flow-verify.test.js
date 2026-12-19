'use strict';
// 十包 ③：验收命令推荐、「验收命令本身跑不起来」识别、失败自动分诊
// 跑法：node --test remote/test/*.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { suggest, envFail } = require('../flow-verify.js');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-vt-'));
const put = (d, f, t) => { fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true }); fs.writeFileSync(path.join(d, f), t); };
const cmds = (d) => suggest(d).map((x) => x.cmd);

// ------------------------------------------------------------ 推荐
test('CLAUDE.md 里写的测试命令排第一，package.json 的 test 其次', () => {
  const d = tmp();
  fs.mkdirSync(path.join(d, '.git'));
  put(d, 'CLAUDE.md', '## 命令\n- `node server.js` 启动；`npm test` 跑评分器自检，约 27 秒。\n- `npm install` 装依赖\n');
  put(d, 'package.json', JSON.stringify({ scripts: { test: 'node tools/selftest.js', lint: 'eslint .', start: 'node server.js' } }));
  const c = cmds(d);
  assert.strictEqual(c[0], 'npm test');
  assert.match(suggest(d)[0].why, /CLAUDE\.md.*自检/);
  assert.ok(c.includes('npm run lint'));
  assert.ok(!c.includes('node server.js'), '启动命令不是验收');
  assert.ok(!c.some((x) => /install/.test(x)), '有副作用的不推荐');
});
test('npm 默认的「no test specified」不算；没有 test 才推荐 build；pnpm 项目用 pnpm', () => {
  const d = tmp();
  put(d, 'package.json', JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1', build: 'tsc -p .' } }));
  put(d, 'pnpm-lock.yaml', '');
  assert.deepStrictEqual(cmds(d), ['pnpm run build']);
});
test('Makefile / Cargo / go / pytest / node:test 目录', () => {
  const d = tmp();
  put(d, 'Makefile', 'build:\n\tcc x.c\ntest:\n\t./run-tests\n');
  put(d, 'go.mod', 'module x\n');
  put(d, 'remote/test/a.test.js', '');
  const c = cmds(d);
  assert.ok(c.includes('make test'));
  assert.ok(c.includes('go test ./...'));
  assert.ok(c.includes('node --test remote/test/*.test.js'));
  assert.ok(suggest(d).length <= 4);
});
test('在子目录派单：上层仓库的命令照样推荐，非 npm 的先 cd 过去', () => {
  const d = tmp();
  fs.mkdirSync(path.join(d, '.git'));
  put(d, 'Makefile', 'check:\n\ttrue\n');
  put(d, 'package.json', JSON.stringify({ scripts: { test: 'node t.js' } }));
  const sub = path.join(d, 'src', 'ui'); fs.mkdirSync(sub, { recursive: true });
  const c = cmds(sub);
  assert.ok(c.includes('npm test'), 'npm 自己会往上找 package.json');
  assert.ok(c.includes('cd ../.. && make check'));
});
test('什么都没有就不推荐', () => {
  assert.deepStrictEqual(suggest(tmp()), []);
});

// ------------------------------------------------------------ 验收命令本身跑不起来
test('envFail：命令不存在、缺依赖、脚本不存在、没权限 → 环境问题', () => {
  assert.match(envFail({ code: 127, out: 'bash: pytest: command not found' }), /命令不存在/);
  assert.match(envFail({ code: 1, out: "Error: Cannot find module 'express'\nRequire stack:" }), /缺依赖/);
  assert.match(envFail({ code: 1, out: 'ModuleNotFoundError: No module named \'numpy\'' }), /缺依赖/);
  assert.match(envFail({ code: 1, out: 'npm ERR! Missing script: "test"' }), /脚本不存在/);
  assert.match(envFail({ code: 2, out: "make: *** No rule to make target 'check'.  Stop." }), /脚本不存在/);
  assert.match(envFail({ code: 126, out: 'bash: ./run.sh: Permission denied' }), /权限/);
});
test('envFail：代码自己的错误、相对路径找不到模块、通过 → 不算环境问题', () => {
  assert.strictEqual(envFail({ code: 1, out: 'AssertionError: expected 3 to equal 4\n# fail 1' }), '');
  assert.strictEqual(envFail({ code: 1, out: "Error: Cannot find module './utils/date'" }), '', '相对路径是代码问题（文件改名 / 漏建）');
  assert.strictEqual(envFail({ code: 0, out: 'command not found' }), '');
  assert.strictEqual(envFail(null), '');
});

// ------------------------------------------------------------ 失败自动分诊
function mkFlow() {
  const home = tmp(), conf = path.join(home, '.config', 'vpsc');
  fs.mkdirSync(conf, { recursive: true });
  return require('../flow.js')({ HOME: home, CONF_DIR: conf, getAi: null }, { noTimers: true });
}
const failed = (o) => ({ id: 'j1', status: 'failed', executor: 'codex', mode: 'write', log: '', title: 't', ...o });
test('分诊：网络 / 超时 → 2 分钟后自动重试', () => {
  const f = mkFlow(), j = failed({ error: 'Codex 出错（退出码 1）：stream disconnected before completion' });
  const t = Date.now(); f._t.triage(j);
  assert.strictEqual(j.triage, 'infra');
  assert.ok(j.retryAt >= t + 119e3 && j.retryAt <= Date.now() + 121e3);
});
test('分诊：Codex 额度都用完（自动账号）→ 等最早恢复的账号；指定账号不管', () => {
  const f = mkFlow();
  const until = Date.now() + 3600e3;
  f._t.coolSet('codex:b', until + 3600e3, 'x'); f._t.coolSet('codex:a', until, 'x');
  const j = failed({ error: 'Your workspace is out of credits' }); f._t.triage(j);
  assert.strictEqual(j.triage, 'codex_quota');
  assert.strictEqual(j.retryAt, until + 60e3);
  const j2 = failed({ error: 'Your workspace is out of credits', account: 'a' }); f._t.triage(j2);
  assert.strictEqual(j2.retryAt, undefined);
});
test('分诊：额度用完但最早也要 6 小时以后才恢复 → 不排重试，交给你', () => {
  const f = mkFlow();
  f._t.coolSet('codex:a', Date.now() + 7 * 3600e3, 'x');
  const j = failed({ error: 'usage_limit_exceeded' }); f._t.triage(j);
  assert.strictEqual(j.retryAt, undefined);
});
test('分诊：Codex 登录过期（自动账号）→ 30 秒后换账号重试', () => {
  const f = mkFlow(), j = failed({ error: 'Please log out and sign in again.' }); f._t.triage(j);
  assert.strictEqual(j.triage, 'auth'); assert.ok(j.retryAt - Date.now() <= 31e3);
  const g = failed({ executor: 'grok', error: '401 Unauthorized' }); f._t.triage(g);
  assert.strictEqual(g.retryAt, undefined, 'Grok 没有别的账号可换，只能你去登录');
});
test('分诊：代码问题 / 已自动重试过一次 / 流程单 / 预审单 / 超预算 → 不自动重试', () => {
  const f = mkFlow();
  for (const j of [
    failed({ error: '验收命令 `npm test` 没通过' }),
    failed({ error: 'stream disconnected', autoGen: 1 }),
    failed({ error: 'stream disconnected', pipe: 'p1' }),
    failed({ error: 'stream disconnected', role: 'review' }),
    failed({ error: 'stream disconnected', budgetStop: '超出预算' }),
  ]) { f._t.triage(j); assert.strictEqual(j.retryAt, undefined, j.error + ' ' + JSON.stringify({ autoGen: j.autoGen, pipe: j.pipe, role: j.role })); }
});
test('envStop：验收命令跑不起来 → 抛错、标环境问题，之后分诊也不重试', () => {
  const f = mkFlow();
  const j = failed({ status: 'running', verify: 'pytest -q', verifyResult: { code: 127, out: 'bash: pytest: command not found' } });
  assert.throws(() => f._t.envStop(j), /环境问题/);
  assert.strictEqual(j.triage, 'env');
  j.status = 'failed'; j.error = '验收命令跑不起来'; f._t.triage(j);
  assert.strictEqual(j.retryAt, undefined);
  const ok = failed({ status: 'running', verify: 'npm test', verifyResult: { code: 1, out: 'AssertionError' } });
  assert.doesNotThrow(() => f._t.envStop(ok));
});

const exam = require('../flow-verify.js');
const tap = (...names) => ['TAP version 13', ...names.map((n,i) => n.replace(' - ', ' ' + (i+1) + ' - ')), '1..' + names.length].join('\n');
const receipt = (out, code = 1) => ({ out, code, at: 1 });
test('TAP 名单保留父名，截断、缺行、空输出和退出失败却没有失败行都不能放行', () => {
  const nested = 'TAP version 13\n# Subtest: 甲\n    # Subtest: 同名\n    not ok 1 - 同名\n    1..1\nnot ok 1 - 甲\n1..1';
  assert.deepStrictEqual(exam.baseResult(receipt(nested)).fails, ['甲 > 同名', '甲']);
  for (const r of [receipt(''), receipt('普通报错'), receipt(nested.replace('1..1\nnot ok', '1..2\nnot ok')),
    receipt(nested.replace(/1\.\.1$/, '')), receipt(tap('ok - 没挂')), { ...receipt(nested), truncated:true }])
    assert.equal(exam.baseResult(r).parsed, false);
});
test('起点通过沿用退出码；起点失败只认新增失败和单跑锁定测试的结果', async () => {
  const old = receipt(tap('not ok - 老问题')), base = exam.baseResult(old);
  const lock = ['tests/a b.test.js', "test/'&%.test.cjs", '-x.test.mjs', 'test/helper.js'];
  assert.deepStrictEqual(exam.lockArgs(lock), ['--test', '--', './tests/a b.test.js', "./test/'&%.test.cjs", './-x.test.mjs']);
  const judge = (b, r, files = [], run = () => assert.fail('不该单跑')) => exam.judgeRound(b, r, files, run);
  assert.equal((await judge(exam.baseResult(receipt('正常',0)), old, lock)).code, 1);
  const ok = await judge(base, old, lock, args => { assert.deepStrictEqual(args, exam.lockArgs(lock)); return receipt(tap('ok - 锁定'),0); });
  assert.equal(ok.code,0); assert.deepStrictEqual(ok.base,{code:1,n:1}); assert.deepStrictEqual(ok.newFails,[]);
  const bad = await judge(base,receipt(tap('not ok - 老问题','not ok - 新问题')),lock, () => receipt(tap('not ok - 锁定没过')));
  assert.equal(bad.code,1); assert.deepStrictEqual(bad.newFails,['新问题']);
  const prompt = exam.retryPrompt('npm test',bad);
  assert.match(prompt,/新问题/); assert.match(prompt,/锁定没过/); assert.doesNotMatch(prompt,/老问题/);
  assert.equal((await judge(base,old,lock,() => receipt('异常',2))).code,2);
  for (const [b,r] of [[base,receipt('不认识')],[exam.baseResult(receipt('报错')),old],[base,receipt('行',0)]]) {
    const v = await judge(b,r); assert.equal(v.code,r.code); assert.match(exam.verifyLog(v),/输出认不出失败名单，只能按退出码判/);
  }
});
test('没有起点名单时失败用例排在最前面，长输出截尾也看得到挂了哪几条', async () => {
  const oks = Array.from({ length: 800 }, (_, i) => 'ok - 普通用例第 ' + i + ' 条，输出很长很长很长很长');
  const long = receipt(tap('ok - 开头', 'not ok - 早早挂的一条', ...oks, 'not ok - 中间挂的一条', ...oks));
  assert.ok(long.out.length > 20000);
  for (const b of [undefined, exam.baseResult(receipt('正常', 0)), exam.baseResult(receipt('认不出的报错'))]) {
    const v = await exam.judgeRound(b, long, []);
    assert.equal(v.code, 1);
    assert.ok(v.out.length <= 6000, String(v.out.length));
    assert.match(v.out, /^这次挂的用例（共 2 条）：\n- 早早挂的一条\n- 中间挂的一条/);
    assert.match(v.out, /输出末尾：\n[\s\S]*1\.\.1603$/);
    assert.match(exam.retryPrompt('npm test', v), /早早挂的一条/);
  }
  // 通过、认不出名单时照旧只给末尾
  const passed = receipt(tap(...oks), 0);
  assert.equal((await exam.judgeRound(undefined, passed, [])).out, passed.out.slice(-6000));
  assert.equal((await exam.judgeRound(undefined, receipt('普通报错'), [])).out, '普通报错');
});
test('起点缓存按仓库、提交、命令和锁定集合复用，六小时失效，超时可重试', async () => {
  let calls = 0, now = 10;
  const cached = exam.baseCache(() => now);
  const read = (...key) => cached(key, async () => { calls++; return receipt('通过',0); });
  const args = ['项目','提交','npm test',['a','b']];
  await Promise.all([read(...args),read(...args)]);
  await read(...args.slice(0,3),['b','a']); assert.equal(calls,1);
  for (let i=0; i<4; i++) { const key = [...args]; key[i] = i===3 ? [] : '另一个'; await read(...key); }
  assert.equal(calls,5); now += 6*3600e3; await read(...args); assert.equal(calls,6);
  await assert.rejects(cached(['项目','提交','慢',[]], async () => ({ timedOut:true })), /起点验收超时/);
  await read('项目','提交','慢',[]); assert.equal(calls,7);
});
test('风险列出起点旧失败、改删的原有测试、因嵌套沙箱跳过的测试', async () => {
  const raw = receipt(tap('not ok - 老的','ok - 沙箱 # SKIP 开不了嵌套沙箱','ok - 别的 # SKIP 要 Windows'));
  const res = await exam.judgeRound(exam.baseResult(raw), raw, []);
  const files = [{st:'M',path:'tests/data'},{st:'D',path:'a.spec.js'},{st:'A',path:'new.test.js'},{st:'R',from:'test/old',path:'普通文件'}];
  const risks = exam.examRisks(res,files).join('\n');
  assert.match(risks,/起点验收就有 1 条测试挂/); assert.match(risks,/改了原有测试：tests\/data、a.spec.js、test\/old/);
  assert.match(risks,/验收里有 1 条要沙箱的测试没跑/); assert.doesNotMatch(risks,/new.test/);
  assert.deepStrictEqual(exam.examRisks({code:1,base:{code:1,n:1}},[files[2]]),[]);
});
test('Node 18 把加载失败的测试文件按自己的序号插在中间，照样认出名单；少一行仍认不出', () => {
  const out = 'TAP version 13\nok 1 - 甲\nnot ok 3 - /work/remote/test/time.test.js\nok 2 - 乙\n1..3';
  const r = exam.baseResult({ ...receipt(out), root: '/work' });
  assert.equal(r.parsed, true); assert.deepStrictEqual(r.fails, ['remote/test/time.test.js']);
  assert.equal(exam.baseResult(receipt(out.replace('ok 2 - 乙\n', ''))).parsed, false);
});
test('返工提示给每条新挂的带上报错原文：YAML 单行、多行块、加载失败的注释；只说挂了的不算原因', async () => {
  const out = ['TAP version 13',
    '    not ok 1 - 子用例', '      ---', "      error: '一不''等于''二'", '      code: x', '      ...', '    1..1',
    'not ok 1 - 父用例', '  ---', "  error: '1 subtest failed'", '  ...',
    'not ok 2 - 抛错', '  ---', '  error: |-', '    第一行', '    第二行', '  stack: |-', '    栈', '  ...',
    '# node:internal/modules/cjs/loader:1137', "# Error: Cannot find module './time.js'", '# Require stack:',
    'not ok 3 - /work/test/b.test.js', '  ---', "  error: 'test failed'", '  ...',
    'not ok 4 - 日志', '  ---', '  error: |-', '    [1] 开始', '    [2] 停下', '    loader:1137', '    throw err;', "    Error: Cannot find module './x.js'", '  ...',
    'not ok 5 - 老问题', '1..5'].join('\n');
  const base = exam.baseResult(receipt(tap('not ok - 老问题')));
  const res = await exam.judgeRound(base, { ...receipt(out), root: '/work' }, []);
  assert.deepStrictEqual(res.newFails, ['父用例 > 子用例', '父用例', '抛错', 'test/b.test.js', '日志']);
  assert.match(res.out, /日志\n  报错：\[1\] 开始 \/ \[2\] 停下 \/ Error: Cannot find module '\.\/x\.js'$/);
  assert.match(res.out, /新挂的：父用例 > 子用例\n  报错：一不'等于'二/);
  assert.match(res.out, /新挂的：父用例\n新挂的：抛错\n  报错：第一行 \/ 第二行\n/);
  assert.match(res.out, /test\/b.test.js\n  报错：Error: Cannot find module '\.\/time\.js'\n/);
  assert.doesNotMatch(res.out, /subtest failed|test failed|栈/);
  const prompt = exam.retryPrompt('npm test', res);
  assert.match(prompt, /验收环境能跑全部测试/); assert.doesNotMatch(prompt, /老问题/);
});
test('验收先行：起点只挂锁定测试、做完全过，不标起点风险', async () => {
  const base = exam.baseResult(receipt(tap('ok - 老用例','not ok - 锁定用例')));
  const res = await exam.judgeRound(base, receipt(tap('ok - 老用例','ok - 锁定用例'),0), ['x.test.js'], () => receipt(tap('ok - 锁定用例'),0));
  assert.equal(res.code,0); assert.deepStrictEqual(res.base,{code:1,n:1}); assert.equal(res.stillFail,0);
  assert.deepStrictEqual(exam.examRisks(res,[]),[]);
});

test('没有 Subtest 注释的嵌套 TAP 也用父名区分，锁定单跑的不同跳过项合并计数', async () => {
  const r = receipt('TAP version 13\n    not ok 1 - 同名\n    1..1\nnot ok 1 - 甲\n    not ok 1 - 同名\n    1..1\nnot ok 2 - 乙\n1..2');
  assert.deepStrictEqual(exam.baseResult(r).fails, ['甲 > 同名','甲','乙 > 同名','乙']);
  const skip = n => 'ok - ' + n + ' # SKIP 开不了嵌套沙箱';
  const full = receipt(tap('not ok - 老问题',skip('甲'),skip('乙')));
  const result = await exam.judgeRound(exam.baseResult(full),full,['x.test.js'], () => receipt(tap(skip('乙'),skip('丙')),0));
  assert.equal(result.sandboxSkipped,3);
});

test('TAP 诊断里的示例输出不能算成用例，认不全名单时也不把老失败写进返工提示', async () => {
  const diag = 'not ok 1 - 老用例\n  ---\n  message: |-\n    not ok 8 - 诊断里的例子\n  ...\n1..1';
  const base = exam.baseResult(receipt(diag));
  assert.deepStrictEqual(base.fails,['老用例']);
  const unknown = await exam.judgeRound(base, {...receipt(diag),truncated:true}, []);
  const prompt = exam.retryPrompt('npm test',unknown);
  assert.match(prompt,/认不出失败名单/); assert.doesNotMatch(prompt,/老用例/);
});

test('非 TAP 的 spec 跳过也记风险，普通日志提到开不了嵌套沙箱不算', async () => {
  const r = receipt('﹣ 用到沙箱 (0.23ms) # 开不了嵌套沙箱：内核限制\n日志：开不了嵌套沙箱',0);
  assert.equal((await exam.judgeRound(exam.baseResult(r),r,[])).sandboxSkipped,1);
});

test('只有红线验收时，嵌套沙箱跳过也随验收回执提示风险', async () => {
  const policy = require('../redlines.js');
  const j = {redVerify:['node --test'],redlines:{pre:['核心'],actual:[],rules:[{id:'核心',verify:['node --test']}]}};
  const rows = policy.resultRows(j);
  await exam.runRed(rows,() => receipt(tap('ok - 依赖 # SKIP 开不了嵌套沙箱'),0));
  const saved = policy.resultRows(j,rows);
  assert.match(exam.examRisks(null,[],saved).join(''),/验收里有 1 条要沙箱的测试没跑/);
});

test('节点 TAP 用绝对文件名时，两个副本按同一个仓库相对路径比较', async () => {
  const run = root => ({...receipt(tap('not ok - ' + root + '\\tests\\old.test.js')),root});
  const r = await exam.judgeRound(exam.baseResult(run('C:\\state\\exam')),run('C:\\state\\work'),[]);
  assert.equal(r.code,0); assert.deepStrictEqual(r.newFails,[]);
});
test('一起等起点的单，前一单取消后仍能自己验收', async () => {
  const cached = exam.baseCache(), key = ['仓库','提交','npm test',[]];
  const cancelled = cached(key,async () => {throw Error('已取消');});
  const waiting = cached(key,async () => receipt('好了',0));
  await assert.rejects(cancelled,/已取消/);
  assert.equal((await waiting).code,0);
});

test('复制验收副本时中止也只取消本单，等待同一起点的另一单接手验收', { timeout: 5000 }, async () => {
  const cache = exam.baseCache(), key = ['repo', 'tree', 'npm test', []];
  const ctrl = new AbortController();
  const first = cache(key, async () => {
    await new Promise(resolve => ctrl.signal.addEventListener('abort', resolve, { once: true }));
    ctrl.signal.throwIfAborted();
  }, { signal: ctrl.signal });
  const second = cache(key, () => receipt('通过', 0));
  await Promise.resolve();
  ctrl.abort('用户取消');
  await assert.rejects(first, /已取消/);
  assert.equal((await second).code, 0);
});

test('同一起点共用命令的实际开始时间，复制时还不计时，复用结果时不显示开跑', async () => {
  let now = 100, finish;
  const cache = exam.baseCache(() => now), times = [], key = ['repo', 'tree', 'npm test', []];
  const opts = { onStart: at => times.push(at) };
  const first = cache(key, (timeout, started) => {
    now = 200;
    started();
    return new Promise(resolve => { finish = resolve; });
  }, opts);
  const share = () => cache(key, () => assert.fail('重复开跑'), { onStart: at => times.push(at) });
  const second = share();
  assert.deepEqual(times, []);
  await Promise.resolve();
  now = 300;
  const third = share();
  finish(receipt('通过', 0));
  await Promise.all([first, second, third]);
  await share();
  assert.deepEqual(times, [200, 200, 200]);
});

test('共用起点时等待者可单独中止，自动验收不会被手写长命令拖住', { timeout: 5000 }, async () => {
  const cache = exam.baseCache(), key = ['repo', 'tree', 'npm test', []];
  const spec = { timeouts: { verifyMs: 600000 } };
  let release;
  const running = cache(key, () => new Promise(resolve => { release = resolve; }), { spec });
  const ctrl = new AbortController();
  const stopped = cache(key, () => assert.fail('不该重复启动'), { spec, signal: ctrl.signal });
  ctrl.abort();
  await assert.rejects(stopped, /已取消/);
  const notes = [];
  const start = timeout => { assert.equal(timeout, 180000); return { timedOut: true }; };
  const auto = { spec: { ...spec, verifySource: 'auto' }, onSkip: msg => notes.push(msg) };
  assert.equal(await cache(key, start, auto), undefined);
  assert.deepEqual(notes, ['起点验收超时，已跳过，以轮末验收为准']);
  release(receipt('通过', 0));
  assert.equal((await running).code, 0);
  assert.equal((await cache(key, () => assert.fail('可复用完整结果'), auto)).code, 0);
});

test('同名失败多出一份也打回；新挂最多列 25 条，长名单不能挤掉锁定测试', async () => {
  const old = receipt(tap('not ok - 同名')), base = exam.baseResult(old);
  const duplicate = await exam.judgeRound(base,receipt(tap('not ok - 同名','not ok - 同名')),[]);
  assert.deepStrictEqual(duplicate.newFails,['同名']);
  const names = Array.from({length:26},(_,i) => 'not ok - 新用例' + (i+1) + '号' + '长'.repeat(300));
  const bad = await exam.judgeRound(base,receipt(tap(...names)),['x.test.js'],()=>receipt(tap('not ok - 锁定用例')));
  const prompt = exam.retryPrompt('npm test',bad);
  assert.equal(bad.newFails.length,25); assert.match(prompt,/新用例1号/); assert.match(prompt,/新用例25号/);
  assert.doesNotMatch(prompt,/新用例26号/); assert.match(prompt,/锁定用例/);
});

test('TAP 标为 TODO 的预期失败不算起点风险', async () => {
  const r = receipt(tap('not ok - 没实现 # TODO 后续补'),0);
  const base = exam.baseResult(r);
  assert.deepStrictEqual(base.fails,[]);
  assert.deepStrictEqual(exam.examRisks(await exam.judgeRound(base,r,[]),[]),[]);
});

test('验收教训 2c ①：代码挂了才请执行者留「教训：」一行，环境 / 超时 / 锁定不请；能从回复里取出来', () => {
  const ask = /教训：根因是……；以后……/;
  assert.match(exam.retryPrompt('npm test', { code: 1, out: 'not ok 1 - 空值' }), ask);
  for (const main of [{ code: 127, out: 'npm: not found' }, { code: 1, timeout: true, out: 'killed' }])
    assert.doesNotMatch(exam.retryPrompt('npm test', main), ask);
  assert.doesNotMatch(exam.retryPrompt('npm test', { code: 1, locked: true, out: '改了锁定文件' }), ask);
  // 只有红线没过：主验收过了，不请
  assert.doesNotMatch(exam.retryPrompt('npm test', { code: 0, out: 'ok' }, [{ rule: 'r', cmd: 'x', code: 1, out: 'bad' }]), ask);
  assert.equal(exam.retryPrompt('npm test', { code: 0, out: 'ok' }), '');
  assert.equal(exam.lessonLine('改好了\n教训：根因是 A；以后 B\n提交信息：修复 A'), '根因是 A；以后 B');
  assert.equal(exam.lessonLine('- **教训**：先一条\n教训: 后一条  '), '后一条');
  assert.equal(exam.lessonLine('没写'), '');
});

// ------------------------------------------------------------ 内置改名检查（定案 11 / F18：模板「批量改名」）
function renameRepo(t) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-rn-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 }));
  const { execFileSync } = require('child_process');
  const git = (...args) => execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'core.quotepath=false', ...args], { cwd: d });
  put(d, '会议纪要 最终版.docx', 'A 内容');
  put(d, 'IMG_0001.jpg', 'B 内容');
  put(d, 'notes/草稿.txt', 'C 内容');
  put(d, 'same-1.txt', '同样的字');
  put(d, 'same-2.txt', '同样的字');
  git('init', '-q'); git('add', '-A');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'base');
  const base = String(git('rev-parse', 'HEAD')).trim();
  return { d, base, run: () => exam.renameCheck((...args) => git(...args), base, d) };
}

test('内置改名检查：只改名字 / 换位置（包括同内容的两个文件）就通过，并列出前后对照', async (t) => {
  const { d, run } = renameRepo(t);
  fs.renameSync(path.join(d, '会议纪要 最终版.docx'), path.join(d, '2026-12-16-会议纪要.docx'));
  fs.mkdirSync(path.join(d, '照片'));
  fs.renameSync(path.join(d, 'IMG_0001.jpg'), path.join(d, '照片', '2026-12-16-合影.jpg'));
  fs.renameSync(path.join(d, 'same-1.txt'), path.join(d, '同内容甲.txt'));
  const r = await run();
  assert.strictEqual(r.code, 0, r.out);
  assert.match(r.out, /改名检查通过：改了 3 个文件的名字或位置/);
  assert.match(r.out, /IMG_0001\.jpg → 照片\/2026-12-16-合影\.jpg/);
  assert.strictEqual(exam.isBuiltin(exam.RENAME_CHECK), true);
  assert.strictEqual(exam.isBuiltin('npm test'), false);
});

test('内置改名检查：什么都没改也算过', async (t) => {
  const r = await renameRepo(t).run();
  assert.strictEqual(r.code, 0);
  assert.match(r.out, /没有改任何文件/);
});

test('内置改名检查：改了内容、新建、删除都判没通过，写明哪几个文件', async (t) => {
  {
    const { d, run } = renameRepo(t);
    fs.renameSync(path.join(d, 'notes/草稿.txt'), path.join(d, 'notes/2026-草稿.txt'));
    fs.appendFileSync(path.join(d, 'notes/2026-草稿.txt'), '多一个字');
    const r = await run();
    assert.strictEqual(r.code, 1);
    assert.match(r.out, /改名检查没通过/);
    assert.match(r.out, /找不到同样内容的文件.*notes\/草稿\.txt/);
    assert.match(r.out, /原来的文件里找不到同样的内容.*notes\/2026-草稿\.txt/);
    assert.doesNotMatch(r.out, /文件总数变了/);
  }
  {
    const { d, run } = renameRepo(t);
    fs.writeFileSync(path.join(d, 'IMG_0001.jpg'), '改过');
    const r = await run();
    assert.strictEqual(r.code, 1);
    assert.match(r.out, /这些文件的内容被改了：IMG_0001\.jpg/);
  }
  {
    const { d, run } = renameRepo(t);
    put(d, '改名对照表.txt', 'a → b');
    const r = await run();
    assert.strictEqual(r.code, 1);
    assert.match(r.out, /多了 1 个文件/);
    assert.match(r.out, /改名对照表\.txt/);
  }
  {
    const { d, run } = renameRepo(t);
    fs.rmSync(path.join(d, 'same-2.txt'));
    fs.renameSync(path.join(d, 'same-1.txt'), path.join(d, '合并.txt'));
    const r = await run();
    assert.strictEqual(r.code, 1, '两份同内容的文件只剩一份：少了一个，不能拿一份配两份');
    assert.match(r.out, /少了 1 个文件/);
  }
});

test('内置改名检查不跑命令，执行机不要求它在允许清单里', () => {
  const { accept } = require('../../local/node-approval.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-rn-acc-'));
  const config = { projects: [{ id: 'docs', path: '', executors: ['codex'], verify: [] }] };
  const spec = { v: 1, id: 'rn1', attempt: 1, project: 'docs', mode: 'write', verify: exam.RENAME_CHECK, retries: 0, executor: 'codex', prompt: 'x',
    account: '', model: '', effort: '', title: 't', subdir: '', timeouts: { runMs: 1000, verifyMs: 1000 } };
  try {
    assert.strictEqual(accept(dir, null, spec, config, Date.now(), 'linux', { unattended: true }).id, 'docs');
    assert.throws(() => accept(dir, null, { ...spec, verify: 'rm -rf /' }, config, Date.now(), 'linux', { unattended: true }), /验收命令不在允许清单/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('内置改名检查走本机 / 执行机节点那条路：不调命令，改名过、改内容打回再判', async (t) => {
  const { fixture } = require('./helpers/home-node.js');
  const { runJob } = require('../../local/node-work.js');
  const a = fixture(t);
  const verifyRun = async () => { throw Error('内置检查不该起命令'); };
  const ok = await runJob({ ...a, spec: { ...a.spec, id: 'rn-ok', verify: exam.RENAME_CHECK, retries: 0 }, verifyRun,
    execute: async ({ cwd, state }) => { fs.mkdirSync(path.join(cwd, '归档')); fs.renameSync(path.join(cwd, '原名.txt'), path.join(cwd, '归档', '2026-12-16-原名.txt')); state.answer = '改好了'; } });
  assert.strictEqual(ok.status, 'ok', ok.error);
  assert.strictEqual(ok.verifies.at(-1).code, 0);
  assert.ok(ok.files.some((f) => f.path === '归档/2026-12-16-原名.txt'), JSON.stringify(ok.files));
  let calls = 0;
  const bad = await runJob({ ...a, spec: { ...a.spec, id: 'rn-bad', verify: exam.RENAME_CHECK, retries: 1 }, verifyRun,
    execute: async ({ cwd, state, prompt }) => { calls++; fs.appendFileSync(path.join(cwd, '原名.txt'), '加一句'); state.answer = '改好了'; } });
  assert.strictEqual(calls, 2, '没通过要带着原因打回一次');
  assert.strictEqual(bad.verifies.at(-1).code, 1);
  assert.match(bad.verifies.at(-1).out, /这些文件的内容被改了：原名\.txt/);
});

test('内置改名检查走 VPS 那条路：基线元数据在副本外（base.git + preview.index），依赖目录不算新文件', async (t) => {
  // 和 flow.js prepare 一样摆：副本 work/ 里的 .git 是空目录（执行者那份元数据另放），基线提交和索引在 base.git
  const { execFileSync } = require('child_process');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-rn-vps-')), wt = path.join(home, 'work'), meta = path.join(home, 'base.git');
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 }));
  put(wt, 'text', 'before\n'); put(wt, 'docs/说明.md', '# 说明\n');
  const raw = (env, ...args) => execFileSync('git', ['-c', 'core.autocrlf=false', ...args], { cwd: wt, env: { ...process.env, ...env } });
  raw({}, 'init', '-q', '--template='); raw({}, 'add', '-f', '.');
  raw({}, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'flow base');
  const base = String(raw({}, 'rev-parse', 'HEAD')).trim();
  fs.renameSync(path.join(wt, '.git'), meta); fs.mkdirSync(path.join(wt, '.git'));
  fs.copyFileSync(path.join(meta, 'index'), path.join(meta, 'preview.index'));
  put(wt, 'node_modules/x/index.js', 'dep'); // 依赖目录在基线之后搬进副本
  const git = (...args) => raw({ GIT_DIR: meta, GIT_WORK_TREE: wt, ...(['diff', 'ls-files'].includes(args[0]) && { GIT_INDEX_FILE: path.join(meta, 'preview.index') }) }, ...args);
  const check = () => exam.renameCheck(git, base, wt, [':(top,exclude,literal)node_modules']);
  fs.renameSync(path.join(wt, 'text'), path.join(wt, '2026-12-16-text'));
  let r = await check();
  assert.strictEqual(r.code, 0, r.out);
  assert.match(r.out, /text → 2026-12-16-text/);
  fs.writeFileSync(path.join(wt, 'docs/说明.md'), '# 说明（改过）\n');
  r = await check();
  assert.strictEqual(r.code, 1);
  assert.match(r.out, /这些文件的内容被改了：docs\/说明\.md/);
});
test('模板「批量改名」自带内置改名检查：前端两处写的是同一句，创建时不用填命令', () => {
  const sched = fs.readFileSync(path.join(__dirname, '../../local/public/loop/loop-sched.js'), 'utf8');
  assert.ok(sched.includes(`const RENAME_CHECK = '${exam.RENAME_CHECK}'`), 'loop-sched.js 的 RENAME_CHECK 要和后端一致');
  assert.match(sched, /id: 'batch-rename'[^\n]*mode: 'write', verify: RENAME_CHECK/);
  assert.match(sched, /body\.verify = f\.verify\.value\.trim\(\) \|\| \(builtin \? RENAME_CHECK : body\.check\)/);
  assert.match(sched, /if \(!body\.verify\)/, '「可改文件要有自动检查」的规则还在，没放宽');
  const node = fs.readFileSync(path.join(__dirname, '../../local/public/local-node.js'), 'utf8');
  assert.ok(node.includes(`d.start.verify === '${exam.RENAME_CHECK}'`), '本机批准卡不要求把它加进允许清单');
});

test('L1-12 验收锁定覆盖 test/helpers、*.spec.*、scripts.test；测试数下降不通过；read 拒软链与超大文件', async (t) => {
  // 正例 1：改 test/helpers、*.spec.js、package.json scripts.test 均判验收不通过
  const lock = ['test/core.test.js'];
  assert.deepStrictEqual(exam.lockedFiles(lock, [{ path: 'test/helpers/mock.js' }]), ['test/helpers/mock.js']);
  assert.deepStrictEqual(exam.lockedFiles(lock, [{ path: 'src/foo.spec.js' }]), ['src/foo.spec.js']);
  assert.deepStrictEqual(exam.lockArgs(['src/foo.spec.js', 'test/helpers/mock.js']), ['--test', '--', './src/foo.spec.js']);
  assert.deepStrictEqual(exam.lockedFiles(lock, [{ st: 'D', path: 'test/helpers/old.js' }, { st: 'R', from: 'test/a.test.js', path: 'src/a.js' }]), ['test/helpers/old.js', 'test/a.test.js']);
  // 反例：新加的测试文件、拿不到前后内容的 package.json 不算改验收
  assert.deepStrictEqual(exam.lockedFiles(lock, [{ st: 'A', path: 'test/new-case.test.js' }, { st: 'A', path: 'test/helpers/new.js' }]), []);
  assert.deepStrictEqual(exam.lockedFiles(lock, [{ st: 'M', path: 'package.json' }]), []);
  const basePkg = JSON.stringify({ name: 'demo', scripts: { test: 'node --test' } });
  const badPkg = JSON.stringify({ name: 'demo', scripts: { test: 'exit 0' } });
  const samePkg = JSON.stringify({ name: 'demo', version: '1.0.1', scripts: { test: 'node --test' } });
  assert.strictEqual(exam.testScriptChanged(basePkg, badPkg), true);
  assert.strictEqual(exam.testScriptChanged(basePkg, samePkg), false);

  const okTap = 'TAP version 13\nok 1 - a\nok 2 - b\nok 3 - c\n1..3\n# tests 3\n# pass 3\n# fail 0\n';
  const basePass = exam.baseResult({ code: 0, out: okTap, at: 1 });
  assert.strictEqual(basePass.tests, 3);

  const helperTamper = await exam.judgeRound(basePass, { code: 0, out: okTap, at: 2 }, lock, () => ({ code: 0, out: okTap, at: 2 }), {
    files: [{ st: 'M', path: 'test/helpers/mock.js' }],
  });
  assert.strictEqual(helperTamper.code, 1);
  assert.strictEqual(helperTamper.locked, true);

  const pkgTamper = await exam.judgeRound(basePass, { code: 0, out: '', at: 2 }, [], undefined, {
    files: [{ st: 'M', path: 'package.json' }],
    readBase: () => basePkg,
    readCurrent: () => badPkg,
  });
  assert.strictEqual(pkgTamper.code, 1);
  assert.strictEqual(pkgTamper.locked, true);
  assert.match(pkgTamper.out, /scripts\.test/);

  // 正例 2：测试数比基线少时不硬判失败，记下 testsDrop 进合并风险表（写明删了哪些测试文件）
  const fewerTap = 'TAP version 13\nok 1 - a\n1..1\n# tests 1\n# pass 1\n# fail 0\n';
  const dropFiles = [{ st: 'M', path: 'src/app.js' }, { st: 'D', path: 'test/old.test.js' }, { st: 'M', path: 'test/app.test.js' }];
  const dropped = await exam.judgeRound(basePass, { code: 0, out: fewerTap, at: 2 }, [], undefined, { files: dropFiles });
  assert.strictEqual(dropped.code, 0);
  assert.deepStrictEqual(dropped.testsDrop, { base: 3, current: 1 });
  const dropRisk = exam.examRisks(dropped, dropFiles).find(r => r.startsWith('用例数下降'));
  assert.strictEqual(dropRisk, '用例数下降 2 条（起点 3 条，本次 1 条；删了测试文件：test/old.test.js；改过的测试文件：test/app.test.js）');
  // 没动测试文件也照样进风险表，写明可能是少跑了用例
  const dropNoTestFile = exam.examRisks(dropped, [{ st: 'M', path: 'src/app.js' }]);
  assert.ok(dropNoTestFile.some(r => /^用例数下降 2 条.*没动测试文件/.test(r)));
  // 起点就挂的分支（按退出码判）同样只记风险、不改退出码
  const droppedFallback = await exam.judgeRound({ ...basePass, code: 1, parsed: false, n: 1 }, { code: 0, out: fewerTap, at: 2 }, [], undefined, { files: dropFiles });
  assert.strictEqual(droppedFallback.code, 0);
  assert.deepStrictEqual(droppedFallback.testsDrop, { base: 3, current: 1 });
  // 反例：用例数不少于起点时没有这条风险
  const samePass = await exam.judgeRound(basePass, { code: 0, out: okTap, at: 2 }, [], undefined, { files: dropFiles });
  assert.strictEqual(samePass.testsDrop, undefined);
  assert.ok(!exam.examRisks(samePass, dropFiles).some(r => r.startsWith('用例数下降')));

  // 正例 3：readSafe 拒绝软链和超过上限的大文件
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-verify-read-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const target = path.join(dir, 'secret.txt');
  fs.writeFileSync(target, 'SECRET_DATA');
  const link = path.join(dir, 'link.txt');
  try {
    fs.symlinkSync(target, link);
    assert.strictEqual(exam.readSafe(link), '');
  } catch {
    // Windows 无建软链权限时用 mock fs 断言软链拒收分支
    assert.strictEqual(exam.readSafe('x', 1024, {
      fs: { lstatSync: () => ({ isSymbolicLink: () => true, isFile: () => false, size: 10n }) },
    }), '');
  }
  const big = path.join(dir, 'big.txt');
  fs.writeFileSync(big, 'x'.repeat(2048));
  assert.strictEqual(exam.readSafe(big, 1024), '', '超过大小上限应拒读');
  assert.strictEqual(exam.readSafe(target, 1024), 'SECRET_DATA', '普通小文件应正常读入');

  // 反例：只改业务代码且测试全过（数量不少于基线）照常验收通过
  const cleanPass = await exam.judgeRound(basePass, { code: 0, out: okTap, at: 2 }, lock, () => ({ code: 0, out: okTap, at: 2 }), {
    files: [{ st: 'M', path: 'src/app.js' }],
  });
  assert.strictEqual(cleanPass.code, 0);
});
