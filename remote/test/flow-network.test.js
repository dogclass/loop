'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { once } = require('node:events');
const flow = require('../flow.js');
const { publicTarget, outboundProxy } = flow;
const wire = require('./fixtures/http-wire.js');

const interfaces = () => ({ eth0: [{ address: '11.1.2.3' }, { address: '2600::a' }] });
const answers = (...addresses) => async () => addresses.map((address) => ({ address }));
test('CONNECT 拒绝内网、链路本地、元数据、宿主和特殊用途地址', async () => {
  for (const host of ['127.0.0.1', '10.1.2.3', '169.254.169.254', '172.31.0.1', '192.168.1.2',
    '0.0.0.0', '100.100.100.200', '168.63.129.16', '224.0.0.1', '[::1]', '[fe80::1]', '[fd00::1]',
    '[::ffff:a00:1]', '[64:ff9b::7f00:1]', '[2002:7f00:1::]', '11.1.2.3', '[2600:0:0:0:0:0:0:a]']) {
    await assert.rejects(publicTarget(host + ':443', answers(), interfaces), /只允许公网/, host);
  }
  for (const target of ['https://example.org', 'user@example.org:80', '[::1]:0', '1.1.1.1:65536', 'example.org:443/path']) {
    await assert.rejects(publicTarget(target, answers(), interfaces));
  }
  assert.deepEqual(await publicTarget('[2606:4700::1111]:443', answers(), interfaces), { host: '2606:4700::1111', port: 443 });
});

test('拒绝解析到回环和混合地址；CONNECT 只拨一次解析过的公网 IP，保留首包', async (t) => {
  const lookups = [], dials = [];
  const lookup = async (host, options) => {
    assert.equal(options.all, true);
    lookups.push(host);
    if (host === 'private.test') return answers('127.0.0.1')();
    if (host === 'mixed.test') return answers('1.1.1.1', '::1')();
    return answers('1.1.1.1')();
  };
  let received = '';
  const proxy = outboundProxy((authority) => publicTarget(authority, lookup, interfaces), (target) => {
    dials.push(target);
    const [client, peer] = wire.pair();
    peer.on('data', (d) => { received += d; });
    process.nextTick(() => client.emit('connect'));
    return client;
  });
  t.after(() => proxy.close());
  async function handshake(target, method = 'CONNECT') {
    const client = wire.connect(proxy.server);
    const data = once(client, 'data');
    client.write(method + ' ' + target + ' HTTP/1.1\r\nHost: localhost\r\n\r\n' + (target === 'public.test:443' ? 'hello' : ''));
    return (await data)[0].toString();
  }
  assert.match(await handshake('/', 'GET'), /405 Method Not Allowed/);
  assert.match(await handshake('private.test:443'), /403 Forbidden/);
  assert.match(await handshake('mixed.test:443'), /403 Forbidden/);
  assert.deepEqual(dials, []);
  assert.match(await handshake('public.test:443'), /200 Connection Established/);
  assert.deepEqual(lookups, ['private.test', 'mixed.test', 'public.test']);
  assert.deepEqual(dials, [{ host: '1.1.1.1', port: 443 }]);
  assert.equal(received, 'hello');
});

test('执行者、验收和检查实际构造的 bwrap 参数均隔离网络', { skip: process.platform === 'win32' }, (t) => {
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'vpsc-args-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const api = flow({ HOME: dir, CONF_DIR: dir }, { noTimers: true });
  for (const mode of ['executor', 'private']) {
    const [cmd, args] = api._t.boxCommand(mode, [], '/', '/bin/true', []);
    assert.equal(cmd, '/usr/bin/bwrap');
    for (const flag of ['--unshare-net', '--unshare-user', '--cap-drop']) assert.ok(args.includes(flag), flag);
    assert.ok(!args.includes('--share-net'));
  }
  for (const executor of ['codex', 'opencode', 'cursor', 'grok']) {
    const [, a] = api._t.boxCommand('executor', [], '/', '/bin/true', [], executor);
    assert.ok(a.includes('--unshare-user'));
    assert.equal(a.includes('--disable-userns'), executor !== 'codex', executor);
    const [, check] = api._t.boxCommand('private', [], '/', '/bin/true', [], executor);
    assert.ok(!check.includes('--disable-userns'));
  }
  const [unshare, args] = api._t.boxCommand('outer', [], '/', '/bin/true', []);
  assert.equal(unshare, '/usr/bin/unshare');
  assert.deepEqual(args.slice(0, 4), ['--map-current-user', '--net', '--', '/usr/bin/bwrap']);
  assert.ok(!args.includes('--share-net'));
  for (const flag of ['--unshare-user', '--disable-userns', '--unshare-ipc', '--unshare-pid', '--unshare-uts', '--cap-drop']) assert.ok(args.includes(flag), flag);
});

test('沙箱转发器：给执行者设代理环境变量，退出码原样传出', async (t) => {
  const probe = require('node:net').createServer();
  const bound = once(probe, 'listening');
  probe.listen(0, '127.0.0.1');
  try { await bound; } catch (e) {
    if (e.code === 'EPERM' || e.code === 'EACCES') return t.skip('当前环境禁止监听回环端口');
    throw e;
  }
  await new Promise((resolve) => probe.close(resolve));
  const { execFile } = require('node:child_process');
  const relay = path.join(__dirname, '..', 'flow-relay.js');
  const run = (code) => new Promise((resolve) => execFile(process.execPath, [relay, process.execPath, '-e', code], (e, out) => resolve({ code: e ? e.code : 0, out })));
  const r = await run('console.log(process.env.HTTPS_PROXY + " " + process.env.no_proxy)');
  assert.equal(r.code, 0);
  assert.match(r.out, /^http:\/\/127\.0\.0\.1:\d+ localhost,127\.0\.0\.1,::1/);
  assert.equal((await run('process.exit(7)')).code, 7);
});

test('沙箱转发器保留原环境并补齐大小写代理变量', () => {
  const env = require('../flow-relay.js').proxyEnv({ KEEP: '1' }, 'http://127.0.0.1:9');
  for (const k of ['HTTP_PROXY', 'https_proxy', 'ALL_PROXY']) assert.equal(env[k], 'http://127.0.0.1:9', k);
  assert.equal(env.KEEP, '1');
});

test('OpenCode 在清空环境的执行沙箱收到合并后的目录权限，验收不带执行者配置', t => {
  const key = 'OPENCODE_CONFIG_CONTENT', prev = process.env[key];
  t.after(() => { if (prev === undefined) delete process.env[key]; else process.env[key] = prev; });
  process.env[key] = JSON.stringify({model:'已有', permission:{external_directory:'allow',bash:'ask','*':'ask'}});
  const { boxCommand } = require('../sandbox.js');
  const [,args] = boxCommand('executor', [], '/', 'opencode', ['run'], 'opencode');
  const i = args.indexOf(key);
  assert.equal(args[i-1],'--setenv'); assert.deepEqual(JSON.parse(args[i+1]),{model:'已有',permission:{bash:'ask','*':'ask',external_directory:'deny'}});
  assert.equal(Object.keys(JSON.parse(args[i+1]).permission).at(-1),'external_directory');
  assert.ok(!boxCommand('private', [], '/', 'node', [])[1].includes(key));
});

test('在 private 验收里实跑 noSandbox，确认还能再开一层', { skip: require('./fixtures/sandbox.js').noSandbox() }, async t => {
  const fixture = require.resolve('./fixtures/sandbox.js');
  const mounts = ['--ro-bind', fixture, '/probe.js', '--ro-bind', process.execPath, '/node'];
  const [cmd,args] = require('../sandbox.js').boxCommand('private', mounts, '/', '/node',
    ['-e', "require('fs').writeSync(1,JSON.stringify(require('/probe.js').noSandbox()))"]);
  const {stdout} = await require('util').promisify(require('child_process').execFile)(cmd,args,{timeout:10000});
  const reason = JSON.parse(stdout);
  if (reason) return t.skip(reason);
  assert.equal(reason,false);
});
