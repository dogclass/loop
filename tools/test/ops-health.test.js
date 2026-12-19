'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ops = require('../../remote/ops.js');
const { partialWrite } = require('../../remote/test/fixtures/partial-write.js');

function setup(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-ops-health-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 }));
  const handle = ops({ HOME: home, listSlotNames: async () => [] });
  const logs = async (unit, pri = '') => {
    let result;
    await handle('/logs', 'GET', new URLSearchParams({ unit, pri }), null, (_, code, obj) => {
      assert.equal(code, 200);
      result = obj;
    });
    return result;
  };
  return { home, logs };
}

test('桌面和 FEC 日志只从末尾限量读，截断的半行整行丢弃，告警过滤和打码照常', async t => {
  const { home, logs } = setup(t);
  const dir = path.join(home, 'vps-console', 'stream'), file = path.join(dir, 'fec.log');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, '旧行\n--key ' + '密'.repeat(160000) + '不应泄漏\n普通消息\nWARN token=sensitive\n完成');
  const readFile = fs.promises.readFile;
  let whole = false;
  t.mock.method(fs.promises, 'readFile', (name, ...args) => {
    if (name === file) whole = true;
    return readFile(name, ...args);
  });
  const header = '==== ~/vps-console/stream/fec.log ====';
  assert.deepEqual((await logs('vpsc-fec')).lines, [header, '普通消息', 'WARN token=***', '完成']);
  assert.equal(whole, false, '没有先读整个文件');
  assert.deepEqual((await logs('vpsc-fec', 'warning')).lines, [header, 'WARN token=***']);
  fs.writeFileSync(file, 'x'.repeat(500000));
  assert.deepEqual((await logs('vpsc-fec')).lines, [header]);
  fs.writeFileSync(file, 'xx\n' + 'a'.repeat(399998) + '\nb');
  const exact = (await logs('vpsc-fec')).lines;
  assert.equal(exact[1].length, 399998, '恰在换行后开始，保留完整第一行');
  assert.equal(exact[2], 'b');
  fs.writeFileSync(path.join(home, '.xvnc.log'), 'ERROR password="with spaces"\n');
  assert.deepEqual((await logs('vpsc-desktop')).lines, ['==== ~/.xvnc.log ====', 'ERROR password="***"']);
});

test('日志缺失与读取失败分别提示，某个来源异常不影响其他来源脱敏', async t => {
  const { home, logs } = setup(t);
  assert.match((await logs('vpsc-desktop')).note, /没有日志文件/);
  fs.mkdirSync(path.join(home, '.xvnc.log'));
  const bad = await logs('vpsc-desktop');
  assert.match(bad.note, /读取失败/);
  assert.doesNotMatch(bad.note, /还没启动/);
  fs.writeFileSync(path.join(home, '.chrome.log'), 'WARN token=private\n');
  const partial = await logs('vpsc-desktop', 'warning');
  assert.match(partial.note, /读取失败/);
  assert.deepEqual(partial.lines, ['==== ~/.chrome.log ====', 'WARN token=***']);
  assert.equal(JSON.stringify(partial).includes(home), false);
  const src = fs.readFileSync(require.resolve('../../local/public/ops.js'), 'utf8');
  const view = { '#lg-unit': { options: [1], value: 'vpsc-desktop' }, '#lg-q': { value: 'warn' } };
  const context = { S: { ready: true }, $: id => (view[id] ||= { dataset: {} }), clearTimeout() {},
    URLSearchParams, vps: async () => partial, esc: String };
  await require('node:vm').runInNewContext(src.slice(src.indexOf('let lgTimer'), src.indexOf('S.snap = null')) + '\nloadLogs()', context);
  assert.match(view['#lg-out'].innerHTML, /读取失败.*WARN token=\*\*\*/s);
});

test('启动清理审计时磁盘满保留原日志，下次启动只留下 180 天内的完整记录', async t => {
  const { home } = setup(t), conf = path.join(home, 'conf');
  const audit = path.join(conf, 'flow', 'audit.jsonl');
  const current = JSON.stringify({ t: Date.now(), who: '我' }) + '\n';
  fs.mkdirSync(path.dirname(audit), { recursive: true });
  fs.writeFileSync(audit, '{"t":1}\n' + current + '{半行');
  const jsonfile = require('../../remote/jsonfile.js'), write = jsonfile.writeText;
  let done;
  t.mock.method(jsonfile, 'writeText', (file, ...args) => {
    const ok = write(file, ...args);
    if (file === audit) done(ok);
    return ok;
  });
  const boot = () => new Promise(resolve => {
    done = resolve;
    require('../../remote/flow.js')({ HOME: home, CONF_DIR: conf }, { noTimers: true, offlineExecutors: true });
  });
  await partialWrite(t, audit, async () => assert.equal(await boot(), false));
  assert.equal(await boot(), true);
  assert.equal(fs.readFileSync(audit, 'utf8'), current);
  if (process.platform !== 'win32') assert.equal(fs.statSync(audit).mode & 0o777, 0o600);
});

test('查看审计按操作人流式保留最近几条，跳过坏行，旧的匹配项仍可找到', async t => {
  const { home } = setup(t), conf = path.join(home, 'conf');
  const audit = path.join(conf, 'flow', 'audit.jsonl');
  const flow = require('../../remote/flow.js')({ HOME: home, CONF_DIR: conf }, { noTimers: true, offlineExecutors: true });
  const rows = Array.from({ length: 1600 }, (_, i) => JSON.stringify({ id: i, who: i < 4 ? 'you' : 'auto', t: Date.now() }));
  fs.writeFileSync(audit, rows.join('\n') + '\nnull\n{坏行\n{"id":1600,"who":"auto"}\n{');
  const readFile = fs.promises.readFile;
  let whole = false;
  t.mock.method(fs.promises, 'readFile', (name, ...args) => {
    if (name === audit) whole = true;
    return readFile(name, ...args);
  });
  const query = async (who, n) => {
    const [status, data] = await flow.handle('/flow/audit', 'GET', new URLSearchParams({ who, n }), null, 'console');
    assert.equal(status, 200);
    return data.list.map(row => row.id);
  };
  assert.deepEqual(await query('you', 3), [3, 2, 1]);
  assert.deepEqual(await query('you', 10), [3, 2, 1, 0]);
  assert.deepEqual(await query('', 2), [1600, 1599]);
  assert.deepEqual(await query('client', 1), []);
  assert.equal(whole, false);
});

const now = new Date(2026, 11, 18, 12).getTime();
const success = '2026-12-18 09:01:00,300 INFO All upgrades installed';
const empty = '2026-12-18 09:02:00,100 INFO No packages found that can be upgraded unattended and no pending auto-removals';
const apt = 'Listing...\nlibx/stable-updates,stable-security 2 amd64 [upgradable from: 1]\nlinux-security/stable 2 all [upgradable from: 1]\n';
async function health({ packages = { code: 0, stdout: apt }, timer = 'active', result = 'success', log = success,
  previous = '', age = 3 * 3600e3, reboot = false, service = 'enabled', active = 'inactive' } = {}) {
  const run = async (cmd, args, opts) => {
    assert.equal(opts.env.LC_ALL, 'C');
    if (cmd === 'apt') {
      assert.deepEqual(args, ['list', '--upgradable']);
      return packages;
    }
    assert.equal(cmd, 'systemctl');
    if (args[0] === 'is-enabled') return { code: service === 'enabled' ? 0 : 1, stdout: service };
    assert.equal(args[0], 'show');
    assert.equal(opts.env.TZ, 'UTC');
    const at = new Date(now - age);
    const last = at.toUTCString().slice(0, 3) + ' ' + at.toISOString().slice(0, 19).replace('T', ' ') + ' UTC';
    if (args.includes('apt-daily-upgrade.timer')) return { code: 0,
      stdout: 'LoadState=loaded\nUnitFileState=enabled\nActiveState=' + timer + '\nLastTriggerUSec=' + last };
    assert.ok(args.includes('apt-daily-upgrade.service'));
    return { code: 0, stdout: 'LoadState=loaded\nActiveState=' + active + '\nResult=' + result + '\nExecMainStatus=0' };
  };
  return ops.updateHealth(run, {
    now, stat: async () => {
      if (reboot === true) return {};
      throw Object.assign(Error('模拟标志文件'), { code: reboot === false ? 'ENOENT' : 'EACCES' });
    },
    tail: async file => {
      if (file.endsWith('reboot-required.pkgs')) return 'linux-image\n';
      if (file.endsWith('.1')) return previous;
      if (log === null) throw Error('日志不可读');
      return log;
    },
  });
}

test('体检从包来源计数，区分成功安装、无须更新和待重启，不拿计时器时间充当安装时间', async () => {
  const h = await health({ reboot: true });
  assert.equal(h.updates.all, 2);
  assert.equal(h.updates.security, 1);
  assert.equal(h.reboot, true);
  assert.equal(h.rebootPkgs, 'linux-image');
  assert.equal(h.autoUpdates.ok, true);
  assert.match(h.autoUpdates.detail, /最近成功安装.*2026-12-18 09:01:00/);
  const clean = await health({ packages: { code: 0, stdout: 'Listing...\n' }, log: empty, previous: success });
  assert.deepEqual(clean.updates, { all: 0, security: 0 });
  assert.equal(clean.reboot, false);
  assert.match(clean.autoUpdates.detail, /本轮无可自动安装/);
  assert.match(clean.autoUpdates.detail, /09:01:00/);
  const noProof = await health({ log: empty });
  assert.notEqual(noProof.autoUpdates.ok, true);
  assert.match(noProof.autoUpdates.detail, /未找到成功安装/);
});

test('权限、锁、仓库、过期、未启用或最近一次失败均不报告自动更新正常', async () => {
  for (const [opts, why] of [
    [{ timer: 'inactive' }, /定时器/], [{ service: 'disabled' }, /未启用/],
    [{ result: 'exit-code' }, /失败/], [{ age: 3 * 86400e3 }, /48 小时/],
    [{ log: null }, /未知/], [{ log: '2026-12-18 09:03:00,321 INFO Starting unattended upgrades script' }, /未知/],
    [{ log: success + '\n2026-12-18 10:00:00,000 ERROR Could not get lock dpkg' }, /锁/],
    [{ log: success + '\n2026-12-18 10:00:00,000 ERROR Failed to fetch https://secret.invalid' }, /仓库/],
    [{ log: success + '\n2026-12-18 10:00:00,000 ERROR Installing the upgrades failed!' }, /失败/],
    [{ log: success.replace('12-18', '12-01') }, /48 小时/],
    [{ active: '' }, /未知/], [{ active: 'activating' }, /未知/],
    [{ age: 3600e3 }, /早于最近触发/],
    [{ log: '2026-12-18 09:01:00,005 ERROR Failed to fetch https://secret.invalid\n' + empty, previous: success }, /仓库/],
    [{ log: success.replace('09:01', '16:00') }, /未知.*未找到成功安装/],
  ]) {
    const auto = (await health(opts)).autoUpdates;
    assert.notEqual(auto.ok, true);
    assert.match(auto.detail, why);
    assert.doesNotMatch(JSON.stringify(auto), /secret\.invalid/);
  }
  for (const packages of [{ code: 1, stdout: 'Listing...' }, { code: 0, stdout: '' },
    { code: 0, stdout: 'Listing...\n???' }, { code: 0, stdout: apt, stderr: 'W: Failed to fetch https://secret.invalid' }]) {
    const h = await health({ packages, reboot: null });
    assert.equal(h.updates.all, null);
    assert.equal(h.updates.security, null);
    assert.match(h.updates.reason, /未知/);
    assert.equal(h.reboot, null);
    assert.doesNotMatch(JSON.stringify(h), /secret\.invalid/);
  }
});

test('同轮更新日志中途轮转仍保留失败，旧文件的成功不能代替本轮结果', async () => {
  const previous = success + '\n2026-12-18 09:01:30,123 ERROR Failed to fetch https://secret.invalid';
  const after = (await health({ previous, log: empty })).autoUpdates;
  assert.equal(after.ok, false);
  assert.match(after.detail, /仓库/);
  assert.doesNotMatch(after.detail, /secret\.invalid/);
  const next = '2026-12-18 09:02:00,010 INFO Starting unattended upgrades script\n' + empty;
  assert.equal((await health({ previous, log: next })).autoUpdates.ok, true);
  for (const log of ['', null, '不认识的内容']) {
    const unknown = (await health({ previous: success, log })).autoUpdates;
    assert.equal(unknown.ok, false);
    assert.match(unknown.detail, /结果未知/);
    assert.match(unknown.detail, /09:01:00/);
  }
});

test('下一轮有独立的开始和安装记录，才清除上次失败', async () => {
  const log = [
    '2026-12-18 08:00:00,121 ERROR Could not get lock dpkg',
    '2026-12-18 09:00:00,222 INFO Starting unattended upgrades script',
    success,
  ].join('\n');
  assert.equal((await health({ log })).autoUpdates.ok, true);
});

test('软件包名称和仓库说明不会误报，未签名的源和不完整索引不能报健康', async () => {
  const info = [
    '2026-12-18 09:00:00,025 INFO Starting unattended upgrades script',
    '2026-12-18 09:00:01,000 INFO Packages that will be upgraded: libgirepository-1.0-1',
    success,
  ].join('\n');
  assert.equal((await health({ log: info })).autoUpdates.ok, true);
  const rejected = await health({ log: info + '\n2026-12-18 09:01:01,000 WARNING The repository test is not signed.' });
  assert.equal(rejected.autoUpdates.ok, false);
  assert.match(rejected.autoUpdates.detail, /仓库/);
  const incomplete = await health({ packages: { code: 0, stdout: 'Listing...\n', stderr: 'W: Some index files could not be read' } });
  assert.equal(incomplete.updates.security, null);
  const ok = await health({ packages: { code: 0, stdout: apt, stderr: 'WARNING: apt does not have a stable CLI interface.' } });
  assert.equal(ok.updates.all, 2);
});

test('维护页查询失败、读取不到重启标志时显示未知，不承诺每天都已安装', async () => {
  const src = fs.readFileSync(require.resolve('../../local/public/ops.js'), 'utf8');
  const data = await health({ packages: { code: 1 }, log: null, reboot: null });
  const view = {};
  const context = { S: { ready: true }, $: id => (view[id] ||= {}), clearTimeout() {},
    vps: async () => ({ ...data, sizes: {}, units: [], jobs: {} }), fmtBytes: String, esc: String };
  await require('node:vm').runInNewContext(src.slice(src.indexOf('let mtTimer'), src.indexOf('let catTimer')) + '\nloadMaint()', context);
  const html = view['#mt-up'].innerHTML;
  assert.match(html, /可更新.*未知/s);
  assert.match(html, /自动安全更新.*未知/s);
  assert.match(html, /需要重启.*未知/s);
  assert.doesNotMatch(html, /都是最新|不需要 ✓|每天也会自动装/);
});

function diagnostics({ v4 = '', v6 = '', ufw = 'Status: active', jail = true } = {}) {
  return async (cmd, args) => {
    const reply = text => text === null ? { code: 1, stdout: '', stderr: 'insufficient permissions' }
      : { code: 0, stdout: text, stderr: '' };
    if (cmd === 'ss') {
      assert.ok(args[0] === '-4' || args[0] === '-6');
      assert.equal(args[1], '-lntupH');
      return reply(args[0] === '-4' ? v4 : v6);
    }
    assert.equal(cmd, 'sudo');
    assert.equal(args[0], '-n');
    if (args[1] === 'ufw') {
      assert.deepEqual(args.slice(2), ['status']);
      return reply(ufw);
    }
    assert.deepEqual(args.slice(1, 3), ['fail2ban-client', 'status']);
    assert.ok(['sshd', 'recidive'].includes(args[3]));
    return reply(jail ? 'Status for the jail: ' + args[3] + '\n' : null);
  };
}

test('只读体检分清 TCP、UDP、回环与双栈通配地址，视频规则不代表已从公网连通', async () => {
  const v4 = [
    'tcp LISTEN 0 511 127.0.0.1:7681 0.0.0.0:*',
    'tcp LISTEN 0 511 0.0.0.0:3001 0.0.0.0:* users:(("node",pid=508,fd=3))',
    'tcp LISTEN 0 511 0.0.0.0:22 0.0.0.0:*',
    'udp UNCONN 0 0 127.0.0.53%lo:53 0.0.0.0:*',
    'udp UNCONN 0 0 0.0.0.0:60996 0.0.0.0:*',
  ].join('\n');
  const v6 = [
    'tcp LISTEN 0 5 [::1]:8384 [::]:*',
    'tcp LISTEN 0 5 [::ffff:127.0.0.1]:7690 [::]:*',
    'tcp LISTEN 0 5 [::]:3002 [::]:*',
    'udp UNCONN 0 0 *:60997 *:*',
    'udp UNCONN 0 0 [::1]:22000 [::]:*',
    'udp UNCONN 0 0 [::]:21027 [::]:*',
  ].join('\n');
  const ufw = 'Status: active\n60996/udp DENY IN Anywhere\n60000:61000/udp (v6) ALLOW IN Anywhere (v6)\n60997/tcp ALLOW IN Anywhere';
  const rows = await ops.networkHealth(diagnostics({ v4, v6, ufw }));
  const [tcp, udp, host, sshd, recidive, cloud] = rows;
  assert.equal(tcp.ok, false);
  assert.match(tcp.detail, /IPv4 .*:3001 工作台.*IPv6 .*:3002 工作台代理/);
  assert.doesNotMatch(tcp.detail, /7681|8384|7690/);
  assert.equal(udp.ok, false);
  assert.match(udp.detail, /60996 视频纠错.*60997 视频媒体.*22000 同步.*21027 同步/);
  assert.doesNotMatch(udp.detail, /127\.0\.0/);
  assert.match(host.detail, /60996 IPv4 DENY.*60997 IPv6 ALLOW/);
  assert.doesNotMatch(host.detail, /60997 IPv4|已放行/);
  assert.equal(sshd.ok && recidive.ok, true);
  assert.match(cloud.detail, /未知/);
  const [safe, quiet] = await ops.networkHealth(diagnostics({ v4: 'tcp LISTEN 0 5 0.0.0.0:22 0.0.0.0:*' }));
  assert.equal(safe.ok && quiet.ok, true);
});

test('状态命令失败或输出不完整时标明未知，转发只认 TCP，保留同次查到的监听', async () => {
  const v4 = 'tcp LISTEN 0 511 127.0.0.1:3333 0.0.0.0:*\nudp UNCONN 0 0 127.0.0.1:4444 0.0.0.0:*';
  const run = diagnostics({ v4, v6: null, ufw: null, jail: false });
  for (const item of await ops.networkHealth(run)) {
    assert.notEqual(item.ok, true);
    assert.match(item.detail, /未知/);
  }
  const broken = await ops.networkHealth(diagnostics({ v4: 'unreadable', ufw: 'unreadable' }));
  assert.match(broken[0].detail, /IPv4.*未知/);
  assert.match(broken[2].detail, /未知/);
  const empty = await ops.networkHealth(diagnostics());
  assert.match(empty[0].detail, /未知/);
  assert.equal(empty[1].ok, false);
  const partial = await ops.networkHealth(async (...args) => ({
    ...await diagnostics({ v4 })(...args), stderr: 'Permission denied',
  }));
  for (const row of partial) assert.match(row.detail, /未知/);
  assert.match((await ops.networkHealth(diagnostics({ ufw: 'Status: inactive' })))[2].detail, /未启用/);
  for (const [query, expected] of [[run, null], [diagnostics({ v4 }), false]]) {
    const handle = ops({ HOME: os.tmpdir(), run: query });
    let data;
    await handle('/listening', 'GET', new URLSearchParams({ ports: '3333,4444' }), null, (_, code, r) => {
      assert.equal(code, 200);
      data = r;
    });
    assert.deepEqual(data, { 3333: true, 4444: expected });
  }
  const src = fs.readFileSync(require.resolve('../../local/public/ops.js'), 'utf8');
  const env = { ...await require('../../remote/platform/linux.js').socketListeners(run),
    procs: [], tuning: {}, failed: [], logins: [] };
  const view = {}, ctx = { S: { ready: true, ov: {}, fw: { list: [] }, fwEnv: env }, FW_INTERNAL: new Set(),
    vps: async () => env, $: id => (view[id] ||= {}), esc: String };
  const vm = require('node:vm');
  await vm.runInNewContext(src.slice(src.indexOf('async function loadEnv()'), src.indexOf('const rsLog')) + '\nloadEnv()', ctx);
  assert.match(view['#env-listen'].innerHTML, /IPv6.*未知.*TCP IPv4.*UDP IPv4/s);
  vm.runInNewContext(src.slice(src.indexOf('function renderFwSuggest()'), src.indexOf('async function editForward')) + '\nrenderFwSuggest()', ctx);
  assert.match(view['#fw-suggest'].innerHTML, /3333/);
  assert.doesNotMatch(view['#fw-suggest'].innerHTML, /4444/);
});
