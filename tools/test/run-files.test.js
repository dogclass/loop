'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { run, failures, softFiles, concurrencyArgs, summary, orderBySlowest, mergeTimes, testEnv } = require('./run-files.js');
const { npmTestArgs } = require('../run-tests.js');

const cwd = 'C:\\repo';
const loc = (f, l) => `  location: '${path.win32.join(cwd, f).replace(/\\/g, '\\\\')}:${l}:1'`;
const block = (n, name, f, type, ind = '') => [`${ind}not ok ${n} - ${name}`, `${ind}  ---`, ind + loc(f, 3).trimStart().replace(/^/, '  '), `${ind}  failureType: '${type}'`, `${ind}  ...`].join('\n');
const tap = (...parts) => parts.join('\n') + '\n# pass 5\n# fail 0\n# cancelled 2\n';

test('npm test 在两核 Linux 上并行跑两个文件，保留用户参数和不支持并发参数的旧版 Node 行为', () => {
  const args = ['--test-name-pattern=真实场景'];
  for (const version of ['18.19.0', '20.10.0', '21.0.0', '22.23.5']) {
    assert.deepEqual(npmTestArgs(args, 'linux', 2, version), ['--test-concurrency=2', ...args], version);
  }
  for (const version of ['18.18.2', '19.9.0', '20.9.0']) {
    assert.deepEqual(npmTestArgs(args, 'linux', 2, version), args, version);
  }
  for (const explicit of [['--test-concurrency=1'], ['--test-concurrency', '3']]) {
    const custom = [...args, ...explicit];
    assert.deepEqual(npmTestArgs(custom, 'linux', 2, '22.0.0'), custom);
  }
  for (const [platform, cores] of [['linux', 1], ['linux', 3], ['linux', 8], ['darwin', 2], ['win32', 2]]) {
    assert.deepEqual(npmTestArgs(args, platform, cores, '22.0.0'), args);
  }
});

test('Windows 限并发：一半逻辑核、至少 2；Linux 和老 Node 不加参数', () => {
  assert.deepEqual(concurrencyArgs('win32', 8, 22, {}), ['--test-concurrency=4']);
  assert.deepEqual(concurrencyArgs('win32', 2, 22, {}), ['--test-concurrency=2']);
  assert.deepEqual(concurrencyArgs('linux', 8, 22, {}), []);
  assert.deepEqual(concurrencyArgs('win32', 8, 18, {}), []);
});

test('VPSC_TEST_CONCURRENCY 手动指定 Windows 并发；乱填的忽略，Linux 照旧不加', () => {
  assert.deepEqual(concurrencyArgs('win32', 8, 22, { VPSC_TEST_CONCURRENCY: '6' }), ['--test-concurrency=6']);
  for (const v of ['0', '-1', '2.5', 'abc', '999', '']) assert.deepEqual(concurrencyArgs('win32', 8, 22, { VPSC_TEST_CONCURRENCY: v }), ['--test-concurrency=4'], v);
  assert.deepEqual(concurrencyArgs('linux', 8, 22, { VPSC_TEST_CONCURRENCY: '6' }), []);
  const calls = [];
  run(['a.test.js'], { cwd, platform: 'win32', major: 22, timesAt: null, env: { VPSC_TEST_CONCURRENCY: '6' }, spawn: (e, args) => { calls.push(args); return { status: 0, stdout: '' }; } });
  assert.ok(calls[0].includes('--test-concurrency=6'));
});

test('按 location 把失败归到文件，父测试的 subtestsFailed 不单列', () => {
  const out = tap(block(1, 'slow', 'remote/test/a.test.js', 'testTimeoutFailure'),
    block(1, 'inner', 'remote/test/b.test.js', 'cancelledByParent', '    '),
    block(2, 'outer', 'remote/test/b.test.js', 'subtestsFailed'));
  const list = failures(out, ['remote/test/a.test.js', 'remote/test/b.test.js'], cwd, 'win32');
  assert.deepEqual(list, [{ file: 'remote/test/a.test.js', type: 'testTimeoutFailure' }, { file: 'remote/test/b.test.js', type: 'cancelledByParent' }]);
  assert.deepEqual(softFiles(list, 'win32'), ['remote/test/a.test.js', 'remote/test/b.test.js']);
});

test('真断言失败、归不上文件、Linux 都不复跑', () => {
  const files = ['remote/test/a.test.js'];
  assert.equal(softFiles(failures(tap(block(1, 'x', 'remote/test/a.test.js', 'testCodeFailure')), files, cwd, 'win32'), 'win32'), null);
  assert.equal(softFiles(failures(tap(block(1, 'x', 'remote/test/zzz.test.js', 'testTimeoutFailure')), files, cwd, 'win32'), 'win32'), null);
  assert.equal(softFiles(failures('not ok 1 - x\n  ---\n  ...\n', files, cwd, 'win32'), 'win32'), null);
  assert.equal(softFiles([{ file: files[0], type: 'testTimeoutFailure' }], 'linux'), null);
  const mixed = tap(block(1, 'slow', 'remote/test/a.test.js', 'testTimeoutFailure'), block(2, 'bad', 'remote/test/a.test.js', 'testCodeFailure'));
  assert.equal(softFiles(failures(mixed, files, cwd, 'win32'), 'win32'), null);
});

test('只超时的文件单独串行复跑：过了算过并写明，没过照常失败；真失败不复跑', () => {
  const files = ['remote/test/a.test.js', 'remote/test/b.test.js'];
  const timeout = tap(block(1, 'slow', 'remote/test/b.test.js', 'testTimeoutFailure'));
  const calls = [];
  const fake = (results) => (exe, args) => { calls.push(args); return results.shift(); };
  let r = run(files, { cwd, platform: 'win32', spawn: fake([{ status: 1, stdout: timeout }, { status: 0, stdout: '# pass 3\n' }]) });
  assert.equal(r.status, 0);
  assert.deepEqual(r.retried, ['remote/test/b.test.js']);
  assert.match(r.sum, /单独复跑通过/);
  for (const a of concurrencyArgs('win32')) assert.ok(calls[0].includes(a)); // Node 18 不认这个参数，就不加
  assert.deepEqual(calls[1].slice(-2), ['--test-concurrency=1', 'remote/test/b.test.js']);

  calls.length = 0;
  r = run(files, { cwd, platform: 'win32', spawn: fake([{ status: 1, stdout: timeout }, { status: 1, stdout: '# fail 1\n' }]) });
  assert.equal(r.status, 1);
  assert.match(r.sum, /仍没过/);

  calls.length = 0;
  r = run(files, { cwd, platform: 'win32', spawn: fake([{ status: 1, stdout: tap(block(1, 'bad', 'remote/test/a.test.js', 'testCodeFailure')) }]) });
  assert.equal(r.status, 1);
  assert.equal(calls.length, 1);
});

test('汇总只列有数的项，pass 总列', () => {
  assert.equal(summary('# pass 3\n# fail 0\n# cancelled 2\n'), '# pass 3，# cancelled 2');
});

test('最慢的先跑：按上次用时从慢到快，没记过的排最前，同用时保持原顺序', () => {
  const files = ['remote/test/a.test.js', 'remote/test/b.test.js', 'remote/test/c.test.js', 'remote/test/new.test.js', 'remote/test/d.test.js'];
  const times = { 'remote/test/a.test.js': 100, 'remote/test/b.test.js': 9000, 'remote/test/c.test.js': 100, 'remote/test/d.test.js': 500 };
  assert.deepEqual(orderBySlowest(files, times, cwd, 'win32'),
    ['remote/test/new.test.js', 'remote/test/b.test.js', 'remote/test/d.test.js', 'remote/test/a.test.js', 'remote/test/c.test.js']);
  // 反斜杠写法也能对上记录
  assert.equal(orderBySlowest(['remote\\test\\a.test.js', 'remote\\test\\b.test.js'], times, cwd, 'win32')[0], 'remote\\test\\b.test.js');
});

test('用时合并：只更新这次跑到的文件，大小写不同也对得上，没报到的保留旧值', () => {
  const old = { 'remote/test/a.test.js': 100, 'remote/test/z.test.js': 7 };
  const reported = { 'C:\\REPO\\remote\\test\\a.test.js': 1234.6, 'C:\\repo\\other\\x.test.js': 5 };
  assert.deepEqual(mergeTimes(old, reported, ['remote/test/a.test.js', 'remote/test/b.test.js'], cwd, 'win32'),
    { 'remote/test/a.test.js': 1235, 'remote/test/z.test.js': 7 });
});

test('Windows 跑完记下用时、下次慢的排前面；timesAt 为 null 或 Linux 不调顺序不加报告器', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-times-'));
  const timesAt = path.join(dir, 'sub', 'test-times.json');
  const files = ['remote/test/a.test.js', 'remote/test/b.test.js'];
  const calls = [];
  const writing = (ms) => (exe, args) => {
    calls.push(args);
    const dest = args.filter((a) => a.startsWith('--test-reporter-destination=') && !a.endsWith('=stdout')).map((a) => a.slice(28))[0];
    if (dest) fs.writeFileSync(dest, JSON.stringify(ms));
    return { status: 0, stdout: '# pass 2\n' };
  };
  try {
    run(files, { cwd, platform: 'win32', major: 22, timesAt, spawn: writing({ 'C:\\repo\\remote\\test\\b.test.js': 5000, 'C:\\repo\\remote\\test\\a.test.js': 10 }) });
    assert.ok(calls[0].some((a) => /time-reporter\.js$/.test(a)));
    assert.deepEqual(calls[0].slice(-2), files); // 第一次没记录，原顺序
    assert.deepEqual(JSON.parse(fs.readFileSync(timesAt, 'utf8')), { 'remote/test/a.test.js': 10, 'remote/test/b.test.js': 5000 });
    calls.length = 0;
    run(files, { cwd, platform: 'win32', major: 22, timesAt, spawn: writing({}) });
    assert.deepEqual(calls[0].slice(-2), ['remote/test/b.test.js', 'remote/test/a.test.js']);
    assert.deepEqual(fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith('vpsc-test-times-' + process.pid + '-')), []); // 报告临时文件已删

    for (const o of [{ platform: 'win32', timesAt: null }, { platform: 'linux', timesAt }, { platform: 'win32', timesAt, major: 18 }]) {
      calls.length = 0;
      run(files, { cwd, major: 22, ...o, spawn: writing({}) });
      assert.ok(!calls[0].some((a) => a.includes('reporter')));
      assert.deepEqual(calls[0].slice(-2), files);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('VPSC_TEST_TMP：设了就把子进程 TMP / TEMP / TMPDIR 指过去并建好目录，不设原样', () => {
  const env = { PATH: 'x', TEMP: 'old' };
  assert.strictEqual(testEnv(env), env);
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-tmpenv-')), 'deep');
  try {
    const e = testEnv({ ...env, VPSC_TEST_TMP: dir });
    assert.deepEqual([e.TMP, e.TEMP, e.TMPDIR, e.PATH], [dir, dir, dir, 'x']);
    assert.ok(fs.statSync(dir).isDirectory());
    let seen;
    run(['a.test.js'], { cwd, platform: 'linux', env: { VPSC_TEST_TMP: dir }, spawn: (exe, args, opt) => { seen = opt.env; return { status: 0, stdout: '' }; } });
    assert.equal(seen.TEMP, dir);
  } finally { fs.rmSync(path.dirname(dir), { recursive: true, force: true }); }
});
