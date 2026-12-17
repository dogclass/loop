'use strict';
// N2 ④-2 / ②：AI 用的自带工具目录（node、简易 npm、视频工具）接在 PATH 最后；简易 npm 只跑项目脚本
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');
const xt = require('../../local/exec-tools.js');
const npm = require('../../local/mini-npm.js');

const tmp = (t, p) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); t.after(() => fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 })); return d; };

test('prepare：建好 node.exe（同一份运行时）、mini-npm.js、npm.cmd、npm；再调不重写；运行时换了就跟着换', async (t) => {
  const d = tmp(t, 'xt-');
  const src = path.join(d, 'runtime.exe');
  fs.writeFileSync(src, 'runtime-v1');
  const bin = await xt.prepare(d, { nodeExe: src, platform: 'win32' });
  assert.equal(bin, xt.binDir(d));
  assert.equal(fs.readFileSync(path.join(bin, 'node.exe'), 'utf8'), 'runtime-v1');
  assert.equal(fs.readFileSync(path.join(bin, 'npm.cmd'), 'utf8'), xt.NPM_CMD);
  assert.doesNotMatch(xt.NPM_CMD, /[^\x00-\x7f]/, '.cmd 里不能有中文（代码页）');
  assert.equal(fs.readFileSync(path.join(bin, 'npm'), 'utf8'), xt.NPM_SH);
  assert.ok(fs.readFileSync(path.join(bin, 'mini-npm.js'), 'utf8').includes('简易 npm'));
  const before = fs.statSync(path.join(bin, 'npm.cmd')).mtimeMs;
  await xt.prepare(d, { nodeExe: src, platform: 'win32' });
  assert.equal(fs.statSync(path.join(bin, 'npm.cmd')).mtimeMs, before, '没变就不重写');
  fs.rmSync(src); fs.writeFileSync(src, 'runtime-v2-longer'); // 更新后的运行时（新文件）
  await xt.prepare(d, { nodeExe: src, platform: 'win32' });
  assert.equal(fs.readFileSync(path.join(bin, 'node.exe'), 'utf8'), 'runtime-v2-longer');
  assert.deepEqual(fs.readdirSync(bin).filter(n => n.endsWith('.tmp')), [], '不留临时文件');
  assert.equal(await xt.prepare(d, { nodeExe: src, platform: 'linux' }), null, 'Linux 执行机不做');
});

test('extendPath：接在 PATH 最后、沿用原来的键名、不重复；PATH 上已有的视频工具不再加；非 Windows 不动', () => {
  const dir = 'C:\\Users\\a\\AppData\\Roaming\\回环\\node';
  const bin = xt.binDir(dir);
  const exists = (p) => p === path.join(bin, 'node.exe');
  const own = () => ({ ffmpeg: 'C:\\Users\\a\\AppData\\Roaming\\回环\\node\\tools\\ffmpeg\\7.1\\ffmpeg.exe', source: 'loop' });
  const env = xt.extendPath({ Path: 'C:\\Windows\\system32;C:\\Program Files\\nodejs' }, dir, { platform: 'win32', exists, find: own });
  assert.deepEqual(Object.keys(env), ['Path']);
  assert.deepEqual(env.Path.split(';'), ['C:\\Windows\\system32', 'C:\\Program Files\\nodejs', bin, 'C:\\Users\\a\\AppData\\Roaming\\回环\\node\\tools\\ffmpeg\\7.1'], '真装的 Node 排在前面');
  assert.equal(xt.extendPath({ ...env }, dir, { platform: 'win32', exists, find: own }).Path, env.Path, '再调不重复');
  assert.equal(xt.extendPath({ PATH: 'C:\\x' }, dir, { platform: 'win32', exists, find: () => ({ ffmpeg: 'C:\\x\\ffmpeg.exe', source: 'path' }) }).PATH, 'C:\\x;' + bin);
  assert.equal(xt.extendPath({ PATH: 'C:\\x' }, dir, { platform: 'win32', exists: () => false, find: () => null }).PATH, 'C:\\x', '什么都没有就不动');
  assert.equal(xt.extendPath({ PATH: 'C:\\x' }, dir, { platform: 'win32', exists, find: () => { throw Error('坏了'); } }).PATH, 'C:\\x;' + bin, '找视频工具出错不影响 node');
  assert.equal(xt.extendPath({ PATH: '/usr/bin' }, dir, { platform: 'linux', exists, find: own }).PATH, '/usr/bin');
});

test('grantBox：低权限账户读得到 tools/，只授权一次', async (t) => {
  const d = tmp(t, 'xt-g-');
  const calls = [];
  await xt.grantBox(d, { grantReadOnly: async (p) => calls.push(p) }); // 还没有 tools/：不授权
  fs.mkdirSync(path.join(d, 'tools'));
  await xt.grantBox(d, { grantReadOnly: async (p) => calls.push(p) });
  await xt.grantBox(d, { grantReadOnly: async (p) => calls.push(p) });
  assert.deepEqual(calls, [path.join(d, 'tools')]);
});

test('简易 npm 解析：test / run / start 带参数；install 之类说要装 Node.js', () => {
  assert.deepEqual(npm.parse(['test']), { name: 'test', args: [] });
  assert.deepEqual(npm.parse(['t', '--', '--grep', 'x']), { name: 'test', args: ['--grep', 'x'] });
  assert.deepEqual(npm.parse(['run', 'build', '--', 'a b']), { name: 'build', args: ['a b'] });
  assert.deepEqual(npm.parse(['run']), { list: true });
  assert.deepEqual(npm.parse(['-v']), { version: true });
  for (const c of ['install', 'i', 'ci', 'add', 'exec', 'init']) assert.deepEqual(npm.parse([c]), { unsupported: c });
});

function project(t) {
  const d = tmp(t, 'mini-npm-');
  const rec = `node -e "require('fs').appendFileSync('log.txt', process.env.npm_lifecycle_event + ':' + process.argv.slice(1).join(',') + '\\n')"`;
  fs.writeFileSync(path.join(d, 'package.json'), JSON.stringify({ name: 'demo', version: '1.0.0', scripts: { pretest: rec, test: rec, build: rec, fail: 'node -e "process.exit(3)"' } }));
  fs.mkdirSync(path.join(d, 'sub'));
  return d;
}
const sink = () => { let s = ''; return { write: (x) => { s += x; }, get text() { return s; } }; };

test('简易 npm 跑项目脚本：pre 脚本先跑、参数接在后面、退出码照传；缺脚本 / install 说人话', (t) => {
  const d = project(t);
  const err = sink(), out = sink();
  assert.equal(npm.main(['test', '--', 'a', 'b c'], { cwd: path.join(d, 'sub'), err, out }), 0, '在子目录里也找得到 package.json');
  assert.deepEqual(fs.readFileSync(path.join(d, 'log.txt'), 'utf8').trim().split('\n'), ['pretest:', 'test:a,b c']);
  assert.equal(npm.main(['run', 'fail'], { cwd: d, err, out }), 3);
  assert.equal(npm.main(['run', 'nope'], { cwd: d, err, out }), 1);
  assert.match(err.text, /缺少脚本「nope」/);
  assert.equal(npm.main(['install'], { cwd: d, err, out }), 1);
  assert.match(err.text, /请先装 Node\.js/);
  assert.equal(npm.main(['run'], { cwd: d, err, out }), 0);
  assert.match(out.text, /build/);
});

test('从工具目录里的 npm 真跑一遍（Windows 走 npm.cmd，别处走 npm 脚本）', async (t) => {
  const d = project(t);
  const tools = tmp(t, 'xt-e2e-');
  const bin = await xt.prepare(tools, { platform: 'win32' }); // 用当前 node 当运行时
  const r = process.platform === 'win32'
    ? spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/c', 'npm.cmd run build -- x'], { cwd: d, env: { ...process.env, PATH: bin + ';' + process.env.PATH }, encoding: 'utf8' })
    : spawnSync('sh', [path.join(bin, 'npm'), 'run', 'build', '--', 'x'], { cwd: d, env: process.env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(path.join(d, 'log.txt'), 'utf8').trim(), 'build:x');
});

test('起点验收和轮末验收也接上自带工具：电脑上没装 Node 时 npm test 照样跑得起来（N2 ⑦ 走查）', async (t) => {
  const { fixture } = require('./helpers/home-node.js');
  const { runJob } = require('../../local/node-work.js');
  const a = fixture(t), bin = xt.binDir(a.dir);
  fs.mkdirSync(bin, { recursive: true }); fs.writeFileSync(path.join(bin, 'node.exe'), '');
  const paths = [];
  const r = await runJob({ ...a, spec: { ...a.spec, verify: 'npm test' }, execute: async () => {},
    verifyRun: async (cmd, args, opts) => {
      const key = Object.keys(opts.env).find((k) => k.toUpperCase() === 'PATH');
      paths.push(String(opts.env[key] || '').split(';').some((d) => d.toLowerCase() === bin.toLowerCase()));
      return { code: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
    } });
  assert.equal(r.status, 'ok', r.error);
  const win = process.platform === 'win32'; // 只有 Windows 接自带工具，别处 PATH 原样
  assert.deepEqual(paths, [win, win], '起点验收、轮末验收都一样');
});
