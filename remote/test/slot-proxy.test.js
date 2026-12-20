'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');

const slotProxy = require('../../local/slot-proxy.js');
const nodeConfig = require('../../local/node-config.js');
const nodeConsole = require('../../local/node-console.js');
const nodeExecutor = require('../../local/node-executor.js');
const accountCli = require('../platform/account-cli.js');
const claudeQuota = require('../claude-quota.js');

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-slotproxy-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function freePortServer(t) {
  return new Promise((resolve, reject) => {
    const srv = net.createServer((sock) => sock.end());
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      t.after(() => srv.close());
      resolve({ srv, port });
    });
    srv.on('error', reject);
  });
}

function unusedPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

test('parseProxyLine supports http, socks5 and ip:port:user:pass formats', () => {
  assert.deepEqual(slotProxy.parseProxyLine('# comment'), null);
  assert.deepEqual(slotProxy.parseProxyLine('   '), null);
  assert.deepEqual(slotProxy.parseProxyLine('http://u1:p1@203.0.113.20:26872'), {
    type: 'http', server: '203.0.113.20', port: 26872, username: 'u1', password: 'p1',
  });
  assert.deepEqual(slotProxy.parseProxyLine('socks5://u2:p2@198.51.100.10:17301'), {
    type: 'socks5', server: '198.51.100.10', port: 17301, username: 'u2', password: 'p2',
  });
  assert.deepEqual(slotProxy.parseProxyLine('203.0.113.30:30332:u3:p:3'), {
    type: 'http', server: '203.0.113.30', port: 30332, username: 'u3', password: 'p:3',
  });
  assert.throws(() => slotProxy.parseProxyLine('not-a-proxy'), /不支持的代理格式/);
});

test('generateClashScript produces valid Clash Verge Script.js and skips reserved ports', () => {
  const { script, mappings } = slotProxy.generateClashScript({
    text: [
      'socks5://alice:sec1@198.51.100.10:17301',
      'http://bob:sec2@203.0.113.20:26872',
      '203.0.113.30:30332:carol:sec3',
    ].join('\n'),
    startPort: 7898,
  });
  assert.deepEqual(mappings.map((m) => m.localPort), [7898, 7901, 7902]);
  assert.equal(JSON.stringify(mappings).includes('sec1'), false);
  assert.equal(JSON.stringify(mappings).includes('sec2'), false);

  // 在沙箱 VM 中真实执行生成的 Script.js 验证语法与结果结构
  const sandbox = {};
  vm.runInNewContext(script + '\nthis.__main = main;', sandbox);
  const cfg = sandbox.__main({
    proxies: [
      { name: '剩余流量: 99GB', type: 'ss' },
      { name: '美国01 中继', type: 'trojan' },
      { name: '日本02 中继', type: 'trojan' },
    ],
    'proxy-groups': [],
    rules: ['MATCH,DIRECT'],
    tun: { enable: true, mtu: 9000 },
  });
  assert.equal(cfg['keep-alive-idle'], 15);
  assert.equal(cfg['keep-alive-interval'], 15);
  assert.equal(cfg['tcp-concurrent'], true);
  assert.equal(cfg['global-client-fingerprint'], 'chrome');
  assert.equal(cfg.tun.mtu, 1500);
  assert.equal(cfg.sniffer['override-destination'], true);
  assert.equal(cfg.dns['respect-rules'], true);
  assert.ok(cfg.dns.nameserver.includes('https://1.1.1.1/dns-query'));
  assert.equal(cfg.listeners.length, 3);
  assert.deepEqual([...cfg.listeners.map((l) => l.port)], [7898, 7901, 7902]);
  assert.ok(cfg['proxy-groups'].some((g) => g.name === 'AI前置-自动故障转移' && g.type === 'fallback'));
  assert.ok(cfg.rules.includes('AND,((NETWORK,UDP),(DST-PORT,443)),REJECT'));
  assert.ok(cfg.proxies.some((p) => p.name === 'Static-ISP-2' && p['dialer-proxy'] === 'AI前置中转'));
});

test('detectExitIpConflicts flags duplicate exit IPs across slots', () => {
  const results = {
    default: { ok: true, ip: '198.51.100.10', country: 'US' },
    '2': { ok: true, ip: '203.0.113.20', country: 'US' },
    '3': { ok: true, ip: '203.0.113.20', country: 'US' },
    '4': { ok: false, error: 'offline' },
  };
  const dups = slotProxy.detectExitIpConflicts(results);
  assert.deepEqual(dups, [{ ip: '203.0.113.20', slots: ['2', '3'] }]);
  assert.equal(results.default.duplicateWith, undefined);
  assert.deepEqual(results['2'].duplicateWith, ['3']);
  assert.deepEqual(results['3'].duplicateWith, ['2']);
});

test('testProxyTcp and assertProxyReady enforce Fail-Closed reachability', async (t) => {
  const { port: openPort } = await freePortServer(t);
  const closedPort = await unusedPort();

  const ok = await slotProxy.assertProxyReady(`http://127.0.0.1:${openPort}`, { slot: '2' });
  assert.equal(ok.ok, true);
  assert.equal(ok.port, openPort);

  await assert.rejects(
    () => slotProxy.assertProxyReady(`http://127.0.0.1:${closedPort}`, { slot: '2', timeoutMs: 200 }),
    /账号 2 专属代理 127\.0\.0\.1:\d+ 未就绪.*已拦截启动以防泄漏 IP/
  );
});

test('ensureIsolatedBrowserProfile hardens DoH and WebRTC without clobbering existing prefs', (t) => {
  const dir = tmpDir(t);
  const preDir = path.join(dir, 'browser-profiles', 'claude-2', 'Default');
  fs.mkdirSync(preDir, { recursive: true });
  fs.writeFileSync(path.join(preDir, 'Preferences'), JSON.stringify({ existing_cookie_key: 'keep-me' }));

  const { userDataDir } = slotProxy.ensureIsolatedBrowserProfile(dir, 'claude', '2');
  const localState = JSON.parse(fs.readFileSync(path.join(userDataDir, 'Local State'), 'utf8'));
  const prefs = JSON.parse(fs.readFileSync(path.join(userDataDir, 'Default', 'Preferences'), 'utf8'));
  assert.deepEqual(localState.dns_over_https, { mode: 'secure', templates: 'https://cloudflare-dns.com/dns-query' });
  assert.equal(prefs.existing_cookie_key, 'keep-me');
  assert.equal(prefs.webrtc.ip_handling_policy, 'disable_non_proxied_udp');
  assert.equal(prefs.webrtc.multiple_routes_enabled, false);

  assert.throws(() => slotProxy.ensureIsolatedBrowserProfile(dir, 'claude', '../evil'), /名称无效/);
});

test('launchIsolatedBrowser binds proxy args, rejects auth URL, and enforces Fail-Closed', async (t) => {
  const dir = tmpDir(t);
  const fakeChrome = path.join(dir, 'chrome.exe');
  fs.writeFileSync(fakeChrome, '');
  const { port: openPort } = await freePortServer(t);
  const closedPort = await unusedPort();

  await assert.rejects(
    () => slotProxy.launchIsolatedBrowser({ dataDir: dir, tool: 'claude', slot: '2', proxyUrl: 'http://u:p@1.2.3.4:8080', chromeExe: fakeChrome }),
    /不支持直接带账密/
  );
  await assert.rejects(
    () => slotProxy.launchIsolatedBrowser({ dataDir: dir, tool: 'claude', slot: '2', proxyUrl: `http://127.0.0.1:${closedPort}`, chromeExe: fakeChrome }),
    /未就绪/
  );

  let launched = null;
  const res = await slotProxy.launchIsolatedBrowser({
    dataDir: dir,
    tool: 'claude',
    slot: '2',
    proxyUrl: `http://127.0.0.1:${openPort}`,
    chromeExe: fakeChrome,
    launch: (exe, args, opts) => {
      launched = { exe, args, opts };
      return { unref() {} };
    },
  });
  assert.equal(res.ok, true);
  assert.equal(res.proxyLabel, `127.0.0.1:${openPort}`);
  assert.equal(launched.exe, fakeChrome);
  assert.ok(launched.args.some((a) => a.startsWith('--user-data-dir=') && a.includes('claude-2')));
  assert.ok(launched.args.includes(`--proxy-server=http://127.0.0.1:${openPort}`));
  assert.ok(launched.args.includes('--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1, EXCLUDE localhost'));
  assert.ok(launched.args.includes('https://claude.ai'));
});

test('node-console slot-proxy actions save, redact labels, and generate Clash script', async (t) => {
  const dir = tmpDir(t);
  nodeConfig.save(dir, { ...nodeConfig.defaults(dir), name: 'local-pc', enabled: false });
  const ctrl = nodeConsole.controller(dir, () => 0, async () => ({}), { loop: true });

  const r1 = await ctrl.action({ action: 'slot-proxy-save', executor: 'claude', slot: '2', proxy: 'http://u1:secretpass@203.0.113.20:26872' });
  assert.equal(r1.saved, true);
  assert.equal(r1.label, '203.0.113.20:26872');
  assert.equal(JSON.stringify(r1).includes('secretpass'), false);
  assert.equal(r1.config.executors.claude.slotProxiesLabels['2'], '203.0.113.20:26872');

  const r2 = await ctrl.action({
    action: 'slot-proxy-save-batch',
    executor: 'claude',
    slotProxies: { default: 'http://127.0.0.1:7898', '2': 'http://127.0.0.1:7901' },
    defaultProxy: 'http://127.0.0.1:7898',
  });
  assert.equal(r2.config.executors.claude.slotProxiesConfigured, 2);
  assert.equal(r2.config.executors.claude.slotProxiesLabels.default, '127.0.0.1:7898');
  assert.equal(r2.config.executors.claude.slotProxiesLabels['2'], '127.0.0.1:7901');

  const r3 = await ctrl.action({ action: 'slot-proxy-probe', executor: 'codex', slots: ['default'] });
  assert.equal(r3.results.default.unconfigured, true);

  const r4 = await ctrl.action({ action: 'clash-script-generate', text: 'http://u:p@1.2.3.4:8080', startPort: 7898 });
  assert.equal(r4.mappings.length, 1);
  assert.equal(r4.mappings[0].localPort, 7898);
});

test('account-cli login injects slot proxy environment variables', async () => {
  let captured = null;
  const fakeSpawn = (exe, params, opts) => {
    captured = { exe, params, opts };
    const ee = new EventEmitter();
    queueMicrotask(() => ee.emit('exit', 0));
    return ee;
  };
  await accountCli.login('claude', '/tmp/claude-2', '/usr/local/bin/claude', false, fakeSpawn, {
    proxy: 'http://127.0.0.1:7901',
  });
  assert.equal(captured.opts.env.HTTP_PROXY, 'http://127.0.0.1:7901');
  assert.equal(captured.opts.env.HTTPS_PROXY, 'http://127.0.0.1:7901');
  assert.equal(captured.opts.env.ALL_PROXY, 'http://127.0.0.1:7901');
  assert.match(captured.opts.env.NO_PROXY, /127\.0\.0\.1/);
});

test('node-executor Fail-Closed blocks execution when explicit slotProxy port is offline', async (t) => {
  const dir = tmpDir(t);
  const closedPort = await unusedPort();
  const cfg = {
    ...nodeConfig.defaults(dir),
    executors: {
      ...nodeConfig.defaults(dir).executors,
      claude: { bin: process.execPath, slotProxies: { '2': `http://127.0.0.1:${closedPort}` } },
    },
  };
  let spawned = false;
  await assert.rejects(
    () => nodeExecutor.execute({
      spec: { id: 'job-failclosed-1', executor: 'claude', accountSlot: '2', mode: 'read', timeouts: { runMs: 5000 } },
      project: { id: 'p1', path: dir, verify: [] },
      cwd: dir,
      dir,
      config: cfg,
      prompt: 'hi',
      state: {},
      emit() {},
      launch: async () => { spawned = true; return { code: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }; },
    }),
    /账号 2 专属代理 127\.0\.0\.1:\d+ 未就绪.*已拦截启动以防泄漏 IP/
  );
  assert.equal(spawned, false);
});

test('claude-quota SOCKS5 handshake authenticates and requests api.anthropic.com:443', async (t) => {
  let sawGreeting = false;
  let sawAuth = false;
  let sawConnectHost = '';
  const srv = net.createServer((sock) => {
    let stage = 'greeting';
    let buf = Buffer.alloc(0);
    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (stage === 'greeting' && buf.length >= 3) {
        sawGreeting = buf[0] === 0x05;
        buf = Buffer.alloc(0);
        stage = 'auth';
        sock.write(Buffer.from([0x05, 0x02]));
      } else if (stage === 'auth' && buf.length >= 2) {
        const uLen = buf[1];
        if (buf.length < 3 + uLen) return;
        const pLen = buf[2 + uLen];
        if (buf.length < 3 + uLen + pLen) return;
        const user = buf.subarray(2, 2 + uLen).toString('utf8');
        const pass = buf.subarray(3 + uLen, 3 + uLen + pLen).toString('utf8');
        sawAuth = user === 'u1' && pass === 'p1';
        buf = Buffer.alloc(0);
        stage = 'connect';
        sock.write(Buffer.from([0x05, 0x00]));
      } else if (stage === 'connect' && buf.length >= 5) {
        const hLen = buf[4];
        if (buf.length < 7 + hLen) return;
        sawConnectHost = buf.subarray(5, 5 + hLen).toString('utf8');
        // 返回非 0 错误码结束握手即可验证已正确发送目标域名，无需外网 TLS
        sock.end(Buffer.from([0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
      }
    });
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => srv.close());
  const { port } = srv.address();

  claudeQuota._reset();
  const r = await claudeQuota('tok-socks5-test', Date.now(), { proxy: `socks5://u1:p1@127.0.0.1:${port}` });
  assert.equal(r.error, 'network');
  assert.equal(sawGreeting, true);
  assert.equal(sawAuth, true);
  assert.equal(sawConnectHost, 'api.anthropic.com');
});
