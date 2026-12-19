'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { Readable } = require('node:stream');
const B = require('../backup.js');
const local = require('../../local/backup.js');
const restore = require('../../tools/restore.js');
const { judge } = require('../flow-beat.js');
const { testWindow } = require('./fixtures/window.js');
function tmp(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-backup-')));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  return dir;
}
function put(home, rel, data = 'fixture') {
  const f = path.join(home, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, data);
}
const pass = '演练用的合成口令-不是真口令';
test('GNU tar 流式打包白名单、解密验签、半包收尾、空间预检、VPS 留三份', { skip: process.platform === 'win32' }, async (t) => {
  const home = tmp(t), localDir = tmp(t), conf = path.join(home, '.config/vpsc');
  const yes = ['.config/vpsc/token', '.config/vpsc/flow/jobs.json', '.config/vpsc/shadow/a', '.config/vpsc/syncthing/key.pem',
    '.config/vpsc/workbench.json', '.cloudcli/settings', '.local/share/freellmapi/db', '.config/freellmapi/env',
    '.config/opencode/opencode.jsonc', '.config/opencode/freellm.key', '.config/systemd/user/freellmapi.service',
    '.config/systemd/user/vpsc-sync.service', '.config/vpsc/flow/-a\nb', 'work/vps-sec/docs/ledger/open.md'];
  const no = ['.claude-alt/.credentials.json', '.codex/auth.json', '.cursor/cli-config.json', '.grok/config.toml',
    '.local/share/opencode/auth.json', '.config/opencode/auth.json', '.config/vpsc/syncthing/index-v1/a',
    '.config/vpsc/backup/prior', '.config/vpsc/gate.sock', 'work/vps-sec/.git/config', 'vps-console/agent.js', '.config/systemd/user/other.service'];
  for (const name of [...yes, ...no]) put(home, name);
  fs.symlinkSync(path.join(home, '.codex'), path.join(conf, 'linked'));
  const b = local.keyRequest(localDir, pass, pass);
  B.installKey(conf, b);
  const service = B.service(home, conf, () => {});
  await assert.rejects(service.pack(() => 0), /空间/);
  assert.deepEqual(service.list(), []);
  for (let i = 0; i < 4; i++) await service.pack(() => Infinity);
  assert.equal(service.list().length, 3);
  const archive = service.file(service.list()[0].name), priv = path.join(localDir, 'backup-key.pem');
  const tar = path.join(localDir, 'verified.tar');
  await restore.decrypt(archive, priv, pass, tar);
  const dest = tmp(t);
  execFileSync('tar', ['-xf', tar, '-C', dest], { stdio: 'ignore' });
  for (const f of yes) assert.equal(fs.readFileSync(path.join(dest, f), 'utf8'), 'fixture', f);
  for (const f of [...no, '.config/vpsc/linked']) assert.ok(!fs.existsSync(path.join(dest, f)), f);
  fs.unlinkSync(tar);
  await assert.rejects(restore.decrypt(archive, priv, 'wrong', tar));
  const data = fs.readFileSync(archive);
  data[data.length - 17] ^= 1;
  put(localDir, 'broken', data);
  await assert.rejects(restore.decrypt(path.join(localDir, 'broken'), priv, pass, tar));
  assert.ok(!fs.existsSync(tar));
  assert.ok(!fs.readdirSync(localDir).some(n => n.endsWith('.part')));
  assert.equal(fs.readFileSync(path.join(conf, 'backup/prior'), 'utf8'), 'fixture');
});
test('下载 SHA-256 错误不入库、中断清理、补拉、保留八份', async (t) => {
  const dir = tmp(t), data = Buffer.from('encrypted fixture'), hash = crypto.createHash('sha256').update(data).digest('hex');
  const names = Array.from({ length: 10 }, (_, i) => 'vpsc-1-' + (1700000000000+i) + '-' + hash + '.bak');
  const list = names.map(name => ({ name, sha256: hash }));
  const ack = [];
  await assert.rejects(local.pull(dir, list, () => Readable.from(['bad']), name => ack.push(name)), /SHA-256/);
  assert.deepEqual(fs.readdirSync(dir), []);
  await assert.rejects(local.pull(dir, list, () => Readable.from((async function* () { yield data; throw Error('断流'); })()), () => {}), /断流/);
  assert.deepEqual(fs.readdirSync(dir), []);
  for (const item of list) await local.pull(dir, [item], () => Readable.from([data]), name => ack.push(name));
  assert.deepEqual(B.names(dir), names.slice(2).reverse());
  assert.deepEqual(ack, names);
  await local.pull(dir, list.slice(-3), () => assert.fail('不应重复下载'), () => {});
});
test('公钥只接受窗口签名，校验实际指纹，重复设置不轮换密钥', async t => {
  const home = tmp(t), conf = path.join(home, '.config/vpsc'), dir = tmp(t);
  fs.mkdirSync(path.join(conf, 'flow'), { recursive: true });
  const sign = testWindow(conf), flow = require('../flow.js')({ HOME: home, CONF_DIR: conf }, { noTimers: true });
  const call = (p, m, b, from) => flow.handle('/flow/' + p, m, new URLSearchParams(), () => b, from);
  const b = local.keyRequest(dir, pass, pass);
  assert.deepEqual(local.keyRequest(dir, pass, pass), b);
  assert.throws(() => local.keyRequest(dir, pass, ''));
  assert.throws(() => local.keyRequest(tmp(t), '短口令', '短口令'), /至少 12/);
  for (const source of ['console', 'mcp', 'client']) assert.equal((await call('backup-key', 'POST', b, source))[0], 403);
  for (const [route, method] of [['backup','GET'], ['backup-run','POST'], ['backup-download','GET'], ['backup-pulled','POST']]) {
    for (const from of ['client', 'mcp']) assert.equal((await call(route, method, {}, from))[0], 403);
  }
  assert.equal((await call('window-action', 'POST', sign(b), 'mcp'))[0], 403);
  const other = local.keyRequest(tmp(t), pass, pass);
  assert.notEqual((await call('window-action', 'POST', { ...sign(b), publicKey: other.publicKey }, 'client'))[0], 200);
  assert.equal((await call('window-action', 'POST', sign(b), 'client'))[0], 200);
  assert.equal((await call('window-action', 'POST', sign(other), 'client'))[0], 400);
});
test('心跳以最近一次成功为准，服务重启也保持 8/14 天边界', () => {
  const start = 1700000000000, day = 864e5;
  const issues = (days) => judge({ backup: { at: start + 8*day, ok: false, okAt: start }, 'backup-pull': { okAt: start } },
    { now: start + days*day, startedAt: start + days*day, backupSince: start }).map(x => x.id).filter(x => x.startsWith('backup'));
  assert.deepEqual(issues(8), []);
  assert.deepEqual(issues(14), ['backup']);
  assert.deepEqual(issues(14.1), ['backup', 'backup-pull']);
});
test('Windows 从 LOCALAPPDATA 选默认目录，口令加密 PEM 可重用', { skip: process.platform !== 'win32' }, t => {
  assert.equal(local.defaultDir(), path.join(process.env.LOCALAPPDATA, 'vpsc', 'backup'));
  const dir = tmp(t), b = local.keyRequest(dir, pass, pass);
  assert.match(fs.readFileSync(path.join(dir, 'backup-key.pem'), 'ascii'), /BEGIN ENCRYPTED PRIVATE KEY/);
  assert.deepEqual(local.keyRequest(dir, pass, pass), b);
});

test('启动只清理自己格式的孤儿半包；tar 出错保留已有成品并报告失败', { skip: process.platform === 'win32' }, async t => {
  const home = tmp(t), conf = path.join(home, '.config/vpsc');
  const stale = '.vpsc-2147483647-' + crypto.randomUUID() + '.part';
  put(conf, 'backup/' + stale);
  put(conf, 'backup/legacy.part');
  put(conf, 'flow/remove-before-tar');
  const b = local.keyRequest(tmp(t), pass, pass);
  B.installKey(conf, b);
  const beats = [];
  const s = B.service(home, conf, (...args) => beats.push(args));
  assert.deepEqual(fs.readdirSync(path.join(conf, 'backup')), ['legacy.part']);
  await s.pack(() => Infinity);
  // 列清单后被删的文件（补丁、临时文件）只算警告，照样打成（打包的是正在用的目录）
  await s.pack(() => { fs.unlinkSync(path.join(conf, 'flow/remove-before-tar')); return Infinity; });
  const before = fs.readdirSync(path.join(conf, 'backup'));
  // tar 真出错：换成一个必定失败的 tar
  const bin = tmp(t), oldPath = process.env.PATH;
  fs.writeFileSync(path.join(bin, 'tar'), '#!/bin/sh\necho boom >&2\nexit 2\n', { mode: 0o755 });
  process.env.PATH = bin + ':' + oldPath;
  try { await assert.rejects(s.pack(() => Infinity), /tar 失败：boom/); } finally { process.env.PATH = oldPath; }
  assert.deepEqual(fs.readdirSync(path.join(conf, 'backup')), before);
  assert.deepEqual(beats.map(e => e[1]), [true, true, false]);
  assert.throws(() => require('../window-proof.js').checkKeyWrite(conf, conf, 'backup.pub'), { status: 403 });
});
test('终端口令关闭回显，保留空格和 Unicode，取消恢复终端，无终端直接报错', async () => {
  const { PassThrough } = require('stream');
  const input = new PassThrough(), modes = [], output = [];
  input.isTTY = true;
  input.setRawMode = b => modes.push(b);
  const read = () => restore.password(input, { write: s => output.push(s) });
  const p = read(); input.write(' 密🙂\b码 \r');
  assert.equal(await p, ' 密码 ');
  const cancelled = read(); input.write('\x03');
  await assert.rejects(cancelled, /中断/);
  assert.deepEqual(modes, [true, false, true, false]);
  assert.ok(!output.join('').includes('密码'));
  assert.throws(() => restore.password({ isTTY: false }), /交互终端/);
});
test('恢复 --to 和 --list 通过认证才输出，覆盖核对项，不写回 HOME', { skip: process.platform === 'win32' }, async t => {
  const home = tmp(t), dir = tmp(t), out = tmp(t), conf = path.join(home, '.config/vpsc');
  const repo = tmp(t), logs = [];
  put(repo, 'a', 'before\n');
  put(conf, 'flow/jobs.json', JSON.stringify([{ id: 'j1', cwd: repo }]));
  put(conf, 'flow/j1.patch', 'diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-before\n+after\n');
  put(conf, 'workbench.json', '{"pass":"never-print-this"}');
  put(home, 'work/proj/.agents/handoff.md', 'handoff');
  put(home, 'work/proj/private-source', 'not archived');
  const sync = path.join(conf, 'syncthing');
  fs.mkdirSync(sync);
  // 全零测试种子对应的合成证书；固定设备 ID 独立于被测函数。
  const sk = crypto.createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420','hex'),Buffer.alloc(32)]), format: 'der', type: 'pkcs8' });
  put(sync, 'key.pem', sk.export({ type: 'pkcs8', format: 'pem' }));
  put(sync, 'cert.pem', Buffer.from('MIHVMIGIAgEBMAUGAytlcDAXMRUwEwYDVQQDDAx0ZXN0LWZpeHR1cmUwHhcNMjYxMTI5MDIxNzE1WhcNMjYxMjI5MDIxNzE1WjAXMRUwEwYDVQQDDAx0ZXN0LWZpeHR1cmUwKjAFBgMrZXADIQA7aie8zrakLWKjqNAqbw1zZTIVdx3iQ6Y6wEihi1naKTAFBgMrZXADQQDekLQGBlzYus9O8/GBknMut0yS+kZA3rgI1kHTRHllI9yrMfT6SSQHLGRXRXVIX3kErFngPUakK1D3yM5w2+UJ','base64'));
  const id = 'KYXEPED-JZRSRWT-TPULGQY-ZBCA4DS-LTAP7YC-DOD2XYD-FNMVWON-XKHG5AD';
  put(sync, 'config.xml', '<configuration><device id="' + id + '"/></configuration>');
  // 用本机 SQLite 建一份合成库。Node 18 无内置 SQLite 时，使用同一份合法的空库页。
  const page = Buffer.alloc(4096);
  page.write('SQLite format 3\0'); page.writeUInt16BE(4096,16);
  Buffer.from([1,1,0,64,32,32]).copy(page,18);
  page.writeUInt32BE(1,28); page.writeUInt32BE(4,44); page.writeUInt32BE(1,56);
  page[100] = 13; page.writeUInt16BE(4096,105);
  put(home, '.local/share/freellmapi/data.db', page);
  const key = local.keyRequest(dir, pass, pass);
  B.installKey(conf, key);
  const s = B.service(home, conf, () => {});
  const archive = s.file((await s.pack(() => Infinity)).name);
  const args = ['--key', path.join(dir,'backup-key.pem'), archive];
  const original = console.log;
  try {
    console.log = (...args) => logs.push(args.join(' '));
    await assert.rejects(restore.main(['--to', out, ...args], () => 'wrong'));
    assert.deepEqual(fs.readdirSync(out), []);
    await restore.main(['--list', ...args], () => pass);
    await restore.main(['--to', out, ...args], () => pass);
    await assert.rejects(restore.main(['--to', out, ...args], () => assert.fail()), /空目录/);
  } finally { console.log = original; }
  const report = logs.join('\n');
  for (const term of ['工作流任务数：1', 'git apply --check 通过', id, 'workbench.json 可读', 'data.db：']) assert.ok(report.includes(term), term);
  assert.ok(!report.includes('never-print-this'));
  assert.equal(fs.readFileSync(path.join(repo, 'a'), 'utf8'), 'before\n');
  assert.equal(fs.readFileSync(path.join(out, 'work/proj/.agents/handoff.md'), 'utf8'), 'handoff');
  assert.ok(!fs.existsSync(path.join(out,'work/proj/private-source')));
});

test('按 VPS 当地周日 04:00 触发，重启补上错过的周次，同一周不重复', { skip: process.platform === 'win32' }, async t => {
  const home = tmp(t), conf = path.join(home, '.config/vpsc');
  fs.mkdirSync(path.join(conf,'flow'), { recursive: true });
  B.installKey(conf, local.keyRequest(tmp(t), pass, pass));
  const sunday = new Date();
  sunday.setDate(sunday.getDate() - sunday.getDay() - 7);
  sunday.setHours(4,0,0,0);
  const sat = new Date(+sunday - 864e5);
  fs.utimesSync(path.join(conf,'backup.pub'), sat, sat);
  const flow = () => require('../flow.js')({ HOME: home, CONF_DIR: conf }, { noTimers: true });
  t.mock.method(fs, 'statfsSync', () => ({ bavail: 2 ** 22, bsize: 4096 }));
  const one = flow()._t;
  await one.backupTick(new Date(+sunday - 1));
  const dir = path.join(conf,'backup');
  assert.deepEqual(B.names(dir), []);
  await Promise.all([one.backupTick(sunday), one.backupTick(sunday)]);
  assert.equal(B.names(dir).length, 1);
  await flow()._t.backupTick(new Date(+sunday + 864e5));
  assert.equal(B.names(dir).length, 1);
});
test('--apply 在合成 HOME 里先停服务再写回，停止失败会中止', { skip: process.platform !== 'linux' }, t => {
  const home = tmp(t), staged = tmp(t), bin = tmp(t);
  put(home, '.config/vpsc/token', 'old-fixture');
  put(staged, '.config/vpsc/token', 'restored-fixture');
  put(staged, '.config/vpsc/backup.pub', 'fixture');
  put(bin, 'systemctl', '#!/bin/sh\ncase "$2" in\nlist-units) echo "vpsc-agent.service loaded active" ;;\nstop) test "$(cat "$HOME/.config/vpsc/token")" = old-fixture && test "$FAIL_STOP" = no ;;\ndaemon-reload) test "$(cat "$HOME/.config/vpsc/token")" = restored-fixture ;;\n*) exit 9 ;;\nesac\n');
  fs.chmodSync(path.join(bin,'systemctl'), 0o700);
  const run = fail => {
    const log = path.join(bin, 'result'), fd = fs.openSync(log, 'w');
    try {
      const { status } = require('node:child_process').spawnSync(process.execPath, [require.resolve('../../tools/restore.js'), '--apply', staged],
        { env: { ...process.env, HOME: home, PATH: bin + path.delimiter + process.env.PATH, FAIL_STOP: fail }, stdio: ['ignore', fd, fd] });
      return { status, output: fs.readFileSync(log, 'utf8') };
    } finally { fs.closeSync(fd); }
  };
  assert.equal(run('yes').status, 1);
  assert.equal(fs.readFileSync(path.join(home,'.config/vpsc/token'),'utf8'), 'old-fixture');
  const result = run('no');
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /逐个执行.*start/);
  assert.equal(fs.readFileSync(path.join(home,'.config/vpsc/token'),'utf8'), 'restored-fixture');
});

test('L3-04：SKIP 排除工作流临时产物；恢复停服务含 gateway 且冲突检查在写入前整批拦截', (t) => {
  // 正例：四类工作流临时产物一律排除
  for (const excluded of [
    '.config/vpsc/flow/x.preview',
    '.config/vpsc/flow/sub/a.preview/file.txt',
    '.config/vpsc/flow/.git-worktree-1',
    '.config/vpsc/flow/.merge-1',
    '.config/vpsc/flow/.undo-abc',
  ]) {
    assert.equal(B.allowed(excluded), false, '应排除：' + excluded);
  }
  // 反例：正常备份路径仍允许
  for (const kept of [
    '.config/vpsc/flow/jobs.json',
    '.config/vpsc/flow/j1.patch',
    '.config/vpsc/token',
  ]) {
    assert.equal(B.allowed(kept), true, '应保留：' + kept);
  }

  // 正例：restore 停服务清单包含 vpsc-gateway.service
  assert.ok(restore.RESTORE_UNITS.includes('vpsc-gateway.service'), '停服务列表必须包含 vpsc-gateway.service');

  // 正例：恢复前一次性冲突检查，有冲突时一个文件都不写（跨平台可直接测试 checkApplyConflicts，Linux 再跑真实 --apply）
  const home = tmp(t), staged = tmp(t);
  put(home, '.config/vpsc/token', 'old-token');
  put(home, '.config/vpsc/flow', 'conflict-file-instead-of-dir');
  put(staged, '.config/vpsc/token', 'new-token');
  put(staged, '.config/vpsc/backup.pub', 'fixture');
  put(staged, '.config/vpsc/flow/jobs.json', '[]');
  const files = ['.config/vpsc', '.config/vpsc/token', '.config/vpsc/backup.pub', '.config/vpsc/flow', '.config/vpsc/flow/jobs.json'];
  assert.throws(() => restore.checkApplyConflicts(staged, files, home), /冲突|链接或文件/);
  assert.equal(fs.readFileSync(path.join(home, '.config/vpsc/token'), 'utf8'), 'old-token');

  if (process.platform === 'linux') {
    const bin = tmp(t);
    const ctlName = 'system' + 'ctl';
    const marker = path.join(bin, 'ctl-called');
    put(bin, ctlName, `#!/bin/sh\necho "$@" >> "${marker}"\n`);
    fs.chmodSync(path.join(bin, ctlName), 0o700);
    const { status, stderr } = require('node:child_process').spawnSync(process.execPath, [require.resolve('../../tools/restore.js'), '--apply', staged],
      { env: { ...process.env, HOME: home, PATH: bin + path.delimiter + process.env.PATH }, encoding: 'utf8', windowsHide: true });
    assert.equal(status, 1);
    assert.match(stderr, /链接或文件/);
    assert.equal(fs.readFileSync(path.join(home, '.config/vpsc/token'), 'utf8'), 'old-token', '存在冲突时一个文件都不应写入');
    assert.equal(fs.existsSync(marker), false, '冲突预检失败时不应提前停服务');
  }
});

test('L3-04：备份遇到不可读文件判为部分失败并列出文件名，正常文件照常成功', async (t) => {
  if (process.platform === 'win32') return;
  const home = tmp(t), conf = path.join(home, '.config/vpsc');
  put(conf, 'token', 'ok-token');
  put(conf, 'flow/unreadable.json', 'secret-body');
  const badFile = path.join(conf, 'flow/unreadable.json');
  B.installKey(conf, local.keyRequest(tmp(t), pass, pass));
  const beats = [];
  const s = B.service(home, conf, (...args) => beats.push(args));
  fs.chmodSync(badFile, 0o000);
  t.after(() => { try { fs.chmodSync(badFile, 0o600); } catch { /* 已清理 */ } });
  // 若以 root 运行则跳过 chmod 000 失效的场景（容器非 root：worker）
  let unreadable = false;
  try { fs.readFileSync(badFile); } catch { unreadable = true; }
  assert.equal(unreadable, true, '测试文件应不可读');
  await assert.rejects(s.pack(() => Infinity), /部分失败.*unreadable\.json/);
  assert.equal(beats[beats.length - 1][1], false);
  assert.match(beats[beats.length - 1][2], /unreadable\.json/);
  assert.deepEqual(s.list(), [], '部分失败时不应产出成功备份');

  // 反例：恢复可读后正常打包成功
  fs.chmodSync(badFile, 0o600);
  const res = await s.pack(() => Infinity);
  assert.ok(res.name);
  assert.equal(s.list().length, 1);
});
