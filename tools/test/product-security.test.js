'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const setup = require('../../local/setup.js');

function fixture(t, profiles = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-product-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ED = { ROOT: dir, STATE_DIR: dir, KEY_FILE: path.join(dir, 'id_ed25519') };
  const handle = setup({ ED, SSH_BIN: 'ssh', getCfg: () => ({ profiles }), readBody: async (r) => r.body,
    hostKeys: { lookup() {} }, json: (res, status, body) => Object.assign(res, { status, body }) });
  return async function request(route, source, body, query = '') {
    const res = { setHeader(k, v) { this[k] = v; } };
    await handle('/api/setup/' + route, { method: body ? 'POST' : 'GET', body, socket: { remoteAddress: source } }, res, new URL('http://localhost/' + query));
    return res;
  };
}
test('同一来源的失败阻止换入口重试；另一来源、页面轮询和核对指纹不受影响', async (t) => {
  const call = fixture(t);
  assert.equal((await call('enter', 'a', {})).status, 404);
  const limited = await call('login', 'a', {});
  assert.equal(limited.status, 429);
  assert.ok(limited['retry-after'] > 0);
  for (let i = 0; i < 30; i++) {
    assert.equal((await call('info', 'a')).status, 200);
  }
  assert.equal((await call('login', 'b', { host: 'example.invalid' })).status, 409);
});
test('来源/全局上限覆盖无须 SSH 的登录请求，窗口过后可继续；失败退避递增', async (t) => {
  const call = fixture(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const login = (source) => call('login', source, { host: 'example.invalid' });
  for (const source of ['a', 'b', 'c']) {
    for (let i = 0; i < 20; i++) assert.equal((await login(source)).status, 409);
    assert.equal((await login(source)).status, 429);
  }
  assert.equal((await login('d'))['retry-after'], 60);
  now += 60000;
  for (const seconds of [1, 2, 4, 8, 60]) {
    assert.equal((await call('enter', 'a', {})).status, 404);
    assert.equal((await login('a'))['retry-after'], seconds);
    now += seconds * 1000;
  }
  assert.equal((await login('a')).status, 409);
});
test('轮换来源仍会触发全局登录退避', async (t) => {
  const call = fixture(t);
  let r;
  for (let i = 0; i < 25; i++) {
    r = await call('enter', 'source' + i, {});
    if (r.status === 429) break;
    assert.equal(r.status, 404);
  }
  assert.equal(r.status, 429);
  assert.equal((await call('login', 'fresh', {})).status, 429);
  assert.equal((await call('servers', 'fresh')).status, 200);
});
test('常规搭建信息只含服务器名字，登录页按需取白名单字段', async (t) => {
  const saved = { id: 'one', host: 'test.invalid', user: 'tester', port: 3022, label: '测试', deployed: true, extra: 'PRIVATE' };
  const call = fixture(t, [saved]);
  assert.deepEqual((await call('info', 'a')).body.profiles, ['测试']);
  const { servers } = (await call('servers', 'a', null, '?view=login')).body;
  assert.deepEqual(servers, [{ id: saved.id, label: saved.label, host: saved.host, user: saved.user, port: saved.port, deployed: true, lastUsed: undefined }]);
});

test('登录页从精简状态和按需服务器列表显示当前连接，删除当前书签后仍显示实际连接', async () => {
  const script = fs.readFileSync(require.resolve('../../local/public/login.js'), 'utf8');
  const elements = new Map();
  const document = { querySelector(id) {
    if (!elements.has(id)) elements.set(id, { addEventListener() {} });
    return elements.get(id);
  } };
  const saved = { id: 'one', label: '测试', user: 'tester', host: 'one.invalid', port: 3022 };
  const routes = {
    '/api/setup/info': { profiles: ['测试'] }, '/api/state': { loggedIn: true, current: 'one' },
    '/api/setup/servers?view=login': { servers: [saved] }, '/api/connection': saved,
  };
  const context = require('node:vm').createContext({
    document, location: { search: '' }, URLSearchParams,
    fetch: async (p) => ({ ok: true, json: async () => { assert.ok(p in routes, p); return routes[p]; } }),
  });
  await require('node:vm').runInContext(script, context);
  assert.match(document.querySelector('#srv-list').innerHTML, /tester@one\.invalid:3022/);
  assert.match(document.querySelector('#cur-text').innerHTML, /tester@one\.invalid/);
  routes['/api/setup/servers?view=login'].servers = [];
  await require('node:vm').runInContext('load()', context);
  assert.equal(document.querySelector('#saved-sec').hidden, true);
  assert.equal(document.querySelector('#cur-banner').hidden, false);
  assert.match(document.querySelector('#cur-text').innerHTML, /tester@one\.invalid/);
});

for (const windows of [false, true]) {
  test(windows ? 'Windows 新备份目录、工作目录和私钥只允许当前 SID 访问' : '新备份目录 0700、私钥 0600，已有文件不变', {
    skip: windows !== (process.platform === 'win32'),
  }, async (t) => {
    const exec = require('node:util').promisify(require('node:child_process').execFile);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-backup-test-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const before = { VPSC_BACKUP_DIR: process.env.VPSC_BACKUP_DIR, VPSC_SETUP_SELFTEST: process.env.VPSC_SETUP_SELFTEST };
    t.after(() => {
      for (const [k, v] of Object.entries(before)) {
        if (v === undefined) delete process.env[k]; else process.env[k] = v;
      }
    });
    const backupRoot = path.join(dir, 'backups'), key = path.join(dir, 'fake');
    fs.mkdirSync(backupRoot);
    const previous = path.join(backupRoot, 'previous');
    fs.writeFileSync(previous, 'previous backup');
    const previousStat = fs.statSync(previous);
    Object.assign(process.env, { VPSC_BACKUP_DIR: backupRoot, VPSC_SETUP_SELFTEST: '1' });
    const sysSsh = windows && path.join(process.env.SystemRoot, 'System32/OpenSSH/ssh.exe');
    const ssh = sysSsh && fs.existsSync(sysSsh) ? sysSsh : 'ssh';
    const keygen = ssh.replace(/ssh(\.exe)?$/, 'ssh-keygen$1');
    await exec(keygen, ['-q', '-t', 'ed25519', '-N', '', '-f', key]);
    const original = fs.readFileSync(key);
    const handle = setup({ ED: { ROOT: dir, STATE_DIR: dir, KEY_FILE: key }, SSH_BIN: ssh,
      getCfg: () => ({}), saveConfig() {}, log() {} });
    const exported = await handle._t.exportKey('test-passphrase');
    const output = path.join(exported, 'id_ed25519');
    assert.deepEqual(fs.readFileSync(key), original);
    assert.notDeepEqual(fs.readFileSync(output), original);
    await assert.rejects(exec(keygen, ['-y', '-P', '', '-f', output]));
    const pub = await exec(keygen, ['-y', '-P', 'test-passphrase', '-f', output]);
    assert.equal(pub.stdout.trim().split(' ')[1], fs.readFileSync(key + '.pub', 'utf8').split(' ')[1]);
    assert.equal(fs.readFileSync(previous, 'utf8'), 'previous backup');
    assert.equal(fs.statSync(previous).ctimeMs, previousStat.ctimeMs);
    if (windows) {
      const work = require('../../local/caller-auth.js').privateTempDir(path.join(dir, 'key-export-'));
      const ps = path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
      const script = `$ErrorActionPreference='Stop'
        $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
        foreach ($p in $env:TEST_DIR,$env:TEST_FILE,$env:TEST_WORK) {
          $r = (Get-Acl -LiteralPath $p).GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])
          if ($r.Count -ne 1 -or $r[0].IdentityReference.Value -ne $sid -or $r[0].AccessControlType -ne 'Allow') { exit 1 }
        }`;
      await exec(ps, ['-NoProfile', '-NonInteractive', '-Command', script], { env: require('../../local/win-ps.js').psEnv({ TEST_DIR: exported, TEST_FILE: output, TEST_WORK: work }) });
    } else {
      assert.equal(fs.statSync(exported).mode & 0o777, 0o700);
      assert.equal(fs.statSync(output).mode & 0o777, 0o600);
    }
  });
}
