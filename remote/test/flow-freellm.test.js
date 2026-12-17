'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const flow = require('../flow.js');
const wire = require('./fixtures/http-wire.js');
const { noSandbox } = require('./fixtures/sandbox.js');

const relayPort = 13011;
const host = '127.0.0.1:' + relayPort;
const configFile = '.config/opencode/opencode.jsonc';
const keyFile = '.config/opencode/freellm.key';
const keyRef = '{file:~/' + keyFile + '}';
const modelList = { auto: { name: 'auto // /* ,} \\"' } };
function fixture(t, opts = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-free-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const write = (file, data) => {
    const dest = path.join(dir, file);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, data, { mode: 0o700 });
  };
  function config(apiKey = keyRef, baseURL = 'http://localhost:3011/v1') {
    write(configFile, `{ // host-only settings
      "plugin": ["host-plugin"], "provider": { "paid": {},
        "freellm": { "npm": "@ai-sdk/openai-compatible", /* keep models */
          "options": { "baseURL": ${JSON.stringify(baseURL)}, "apiKey": ${JSON.stringify(apiKey)}, },
          "models": ${JSON.stringify(modelList)}, },
      }, }`);
  }
  const api = flow({ HOME: dir, CONF_DIR: path.join(dir, 'conf') }, { noTimers: true, ...opts });
  function files(executor, model, cwd) {
    const fds = [];
    t.after(() => fds.forEach((fd) => fs.closeSync(fd)));
    return { ...api._t.executorFiles({ executor, model, cwd, tmp: path.join(dir, 'job') }, process.execPath, fds), fds };
  }
  return { dir, config, write, files, api };
}

test('按模型生成单 provider 配置，引用密钥按 fd 只读挂载，明文配置走独立 fd', { skip: process.platform !== 'linux' }, (t) => {
  const { dir, config, write, files } = fixture(t);
  write(keyFile, 'fixture');
  config();
  for (const model of ['freellm/auto', undefined]) {
    const { mounts, fds, gateway } = files('opencode', model);
    assert.equal(gateway.port, 3011);
    assert.deepEqual(JSON.parse(gateway.data), { provider: { freellm: { npm: '@ai-sdk/openai-compatible',
      options: { baseURL: 'http://' + host + '/v1', apiKey: keyRef }, models: modelList } } });
    assert.deepEqual(mounts.slice(-6), ['--ro-bind-data', '3', '/home/worker/' + keyFile, '--ro-bind-data', '4', '/home/worker/' + configFile]);
    assert.equal(fds.length, 1);
    assert.equal(fs.readlinkSync('/proc/self/fd/' + fds[0]), path.join(dir, keyFile));
  }
  const literal = 'test // ,} /* string */';
  config(literal);
  const { mounts, fds, gateway } = files('opencode', 'freellm/auto');
  assert.equal(JSON.parse(gateway.data).provider.freellm.options.apiKey, literal);
  assert.deepEqual(mounts.slice(-3), ['--ro-bind-data', '3', '/home/worker/' + configFile]);
  assert.deepEqual(fds, []);
  assert.ok(!mounts.join(' ').includes(literal));
  assert.deepEqual(fs.readdirSync(path.join(dir, 'job/executor-home')), []);
});

test('自定义免费前缀选择同名 provider，列模型时跳过非回环接口', { skip: process.platform !== 'linux' }, (t) => {
  const { api, write, files } = fixture(t);
  api.cfg().autoModel = { freeProviders: ['other/', 'gateway/'] };
  write(configFile, JSON.stringify({ provider: {
    other: { options: { baseURL: 'https://other.invalid/v1' } },
    gateway: { options: { baseURL: 'http://localhost:4123/v1' }, models: modelList },
  } }));
  for (const model of [undefined, 'gateway/auto']) {
    const { gateway } = files('opencode', model);
    assert.equal(gateway.port, 4123);
    assert.deepEqual(Object.keys(JSON.parse(gateway.data).provider), ['gateway']);
  }
  assert.ok(!files('opencode', 'freellm/auto').gateway);
});

test('不需要或无法安全装入 FreeLLM 时沿用原挂载列表', { skip: process.platform !== 'linux' }, (t) => {
  const { dir, config, write, files, api } = fixture(t);
  write('.codex/auth.json', '{}');
  write('.local/share/opencode/auth.json', '{}');
  const unchanged = (executor, model, cwd) => {
    const login = executor === 'codex' ? '.codex/auth.json' : '.local/share/opencode/auth.json';
    const { mounts, fds, gateway } = files(executor, model, cwd);
    assert.ok(!gateway);
    assert.equal(fds.length, 1);
    assert.deepEqual(mounts, ['--ro-bind', fs.realpathSync(process.execPath), '/opt/executor/tool',
      '--bind', path.join(dir, 'job/executor-home'), '/home/worker', '--ro-bind-data', '3', '/home/worker/' + login]);
  };
  config('fixture');
  unchanged('codex', 'freellm/auto');
  unchanged('opencode', 'paid/model');
  unchanged('opencode', 'opencode/example-free');
  api.cfg().autoModel = { sensitive: ['secret-repo'] }; // 敏感目录默认空表，测试自己配
  unchanged('opencode', '', path.join(dir, 'secret-repo'));
  for (const url of ['http://example.org:3011/v1', 'https://localhost:3011/v1', 'http://127.1:3011/v1']) {
    config('fixture', url);
    unchanged('opencode', 'freellm/auto');
  }
  for (const contents of ['{"provider":{"paid":{}}}', '/* unfinished', '{"provider":',
    '{"provider":{"freellm":{"options":{"baseURL":"http://localhost:3011/v1"},"models":{,}}}}']) {
    write(configFile, contents);
    unchanged('opencode');
  }
  config();
  unchanged('opencode'); // 引用文件不存在
  fs.symlinkSync(path.join(dir, '.codex/auth.json'), path.join(dir, keyFile));
  unchanged('opencode');
  fs.unlinkSync(path.join(dir, configFile));
  unchanged('opencode');
  const offline = fixture(t, { offlineExecutors: true });
  offline.config('fixture');
  assert.ok(!offline.files('opencode', 'freellm/auto').gateway);
});

test('FreeLLM 窄通道核对每个 HTTP 请求，重写 Host 并转发模型请求和响应', async (t) => {
  const seen = [];
  const upstream = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    seen.push([req.method, req.url, req.headers.host, req.headers.authorization, body]);
    res.end('from gateway');
  });
  const proxy = flow.freeProxy(3011, (options, cb) => {
    assert.equal(options.hostname, '127.0.0.1');
    assert.equal(options.port, 3011);
    return http.request({ ...options, agent: undefined, createConnection: () => wire.connect(upstream) }, cb);
  });
  t.after(() => proxy.close());
  async function send(method, url, authority = host, headers = '', body = '') {
    const client = wire.connect(proxy.server);
    const response = [];
    client.on('data', (d) => response.push(d));
    const ended = once(client, 'end');
    client.write(method + ' ' + url + ' HTTP/1.1\r\nHost: ' + authority + '\r\nConnection: close\r\n' + headers + '\r\n' + body);
    await ended;
    return Buffer.concat(response).toString();
  }
  assert.match(await send('GET', '/v1/models?q=1'), /200 OK[\s\S]*from gateway/);
  assert.match(await send('POST', '/v1/chat/completions', host, 'Authorization: Bearer fixture\r\nContent-Length: 2\r\n', '{}'), /200 OK[\s\S]*from gateway/);
  assert.match(await send('GET', '/v1/models', host, 'Transfer-Encoding: chunked\r\n', '2\r\n{}\r\n0\r\n\r\n'), /200 OK/);
  for (const url of ['/', '/api/x', '/v1/../api', '/v1/%2e%2e/api', '/v1/..%2fapi', 'http://localhost:3001/v1/models']) {
    assert.match(await send('GET', url), /403 Forbidden\r\nconnection: close/i, url);
  }
  for (const [method, url, authority] of [['DELETE', '/v1/models', host], ['GET', '/v1/models', '127.0.0.1:3001'], ['CONNECT', 'localhost:3011', host]]) {
    assert.match(await send(method, url, authority), /403 Forbidden/i);
  }
  assert.deepEqual(seen, [
    ['GET', '/v1/models?q=1', '127.0.0.1:3011', undefined, ''],
    ['POST', '/v1/chat/completions', '127.0.0.1:3011', 'Bearer fixture', '{}'],
    ['GET', '/v1/models', '127.0.0.1:3011', undefined, '{}'],
  ]);
});

test('关单时中断尚未结束的网关请求', async () => {
  let upstreamClosed;
  const upstream = http.createServer();
  const started = once(upstream, 'request');
  const proxy = flow.freeProxy(3011, (options, cb) => {
    const up = http.request({ ...options, agent: undefined, createConnection: () => wire.connect(upstream) }, cb);
    upstreamClosed = new Promise((done) => up.once('close', done));
    return up;
  });
  const client = wire.connect(proxy.server);
  client.write('GET /v1/models HTTP/1.1\r\nHost: ' + host + '\r\n\r\n');
  await started;
  await proxy.close();
  await upstreamClosed;
});

test('真沙箱经转发口列出模型、完成免费体检，不能直连主机端口', { skip: noSandbox() }, async (t) => {
  const { api, dir, config, write } = fixture(t);
  const upstream = http.createServer((req, res) => res.end(req.url === '/v1/models' ? 'freellm/auto\n' : 'unexpected'));
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => new Promise((done) => upstream.close(done)));
  config(keyRef, 'http://127.0.0.1:' + upstream.address().port + '/v1');
  write(keyFile, 'fixture');
  write('.opencode/bin/opencode', `#!/bin/sh
set -eu
config="$HOME/${configFile}"
test -r "$HOME/${keyFile}"
if (echo x >> "$config") 2>/dev/null || (echo x >> "$HOME/${keyFile}") 2>/dev/null; then exit 1; fi
base=$(/run/vpsc-node -p 'JSON.parse(require("fs").readFileSync(process.argv[1])).provider.freellm.options.baseURL' "$config")
test "$(curl -fsS --max-time 3 "$base/models")" = freellm/auto
for port in 3011 ${upstream.address().port}; do
  if curl -s --max-time 2 "http://127.0.0.1:$port/" >/dev/null; then exit 1; fi
done
case "$1" in models) echo freellm/auto ;; run) cat probe.txt ;; esac
`);
  const [rc, health] = await api.handle('/flow/free-health', 'POST', new URLSearchParams(), () => ({}), 'console');
  assert.equal(rc, 200);
  assert.deepEqual(health.results.map(({ id, ok }) => ({ id, ok })), [{ id: 'freellm/auto', ok: true }]);
  assert.deepEqual(fs.readdirSync(path.join(dir, '.cache/vpsc-flow')), []);
});
