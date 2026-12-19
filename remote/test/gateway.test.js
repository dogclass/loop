'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { startGateway } = require('../gateway.js');
const core = require('../gateway-core.js');
const beats = require('../flow-beat.js');
const { writeJson, writeText } = require('../jsonfile.js');
const samples = require('./fixtures/errors.json').gateway;

const endpoint = { anthropic: '/v1/messages', openai: '/v1/chat/completions' };
const { once, EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const wire = require('./fixtures/http-wire.js');

// 正常用回环随机端口。受限 CI 只替换 socket，两端仍运行相同的 HTTP 服务及解析器。
const preparedTransport = new WeakSet();
async function localTransport(t, memoryOnly) {
  if (preparedTransport.has(t)) return;
  preparedTransport.add(t);
  if (!memoryOnly) {
    const probe = http.createServer();
    try { await listen(probe); await close(probe); return; }
    catch (e) { if (!['EPERM', 'EACCES'].includes(e.code)) throw e; }
  }
  const servers = new Map();
  t.mock.method(http.Server.prototype, 'listen', function (port, host, cb) {
    assert.equal(port, 0);
    assert.equal(host, '127.0.0.1');
    const n = 30000 + servers.size;
    servers.set(n, this);
    this.address = () => ({ port: n, address: host });
    if (cb) this.once('listening', cb);
    process.nextTick(() => this.emit('listening'));
    return this;
  });
  const request = http.request;
  t.mock.method(http, 'request', (url, opts, cb) => {
    const server = servers.get(Number(new URL(url).port));
    assert.ok(server);
    return request(url, { ...opts, createConnection() {
      const [client, socket] = wire.pair();
      for (const end of [client, socket]) end.once('close', () => {
        if (!end.peer.destroyed && !end.peer.readableEnded) end.peer.push(null);
      });
      server.emit('connection', socket);
      return client;
    } }, cb);
  });
}
async function send(url, method, headers, body) {
  const req = http.request(url, { method, headers: { ...headers, connection: 'close' } });
  const response = once(req, 'response');
  req.end(Buffer.isBuffer(body) ? body : JSON.stringify(body));
  const [incoming] = await response;
  return new Response(Readable.toWeb(incoming), { status: incoming.statusCode, headers: incoming.headers });
}
const json = (res, data, code = 200) => {
  res.writeHead(code, { 'content-type': 'application/json' });
  res.end(JSON.stringify(data));
};
async function listen(server) {
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  return 'http://127.0.0.1:' + server.address().port;
}
function close(server) {
  const result = new Promise(resolve => server.close(resolve));
  server.closeAllConnections();
  return result;
}
async function setup(t, kinds = ['openai', 'openai'], options = {}) {
  await localTransport(t, options.memoryOnly);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-'));
  const file = name => path.join(dir, name);
  const read = name => JSON.parse(fs.readFileSync(file(name)));
  const admin = randomUUID(), prompt = randomUUID(), reply = randomUUID();
  writeText(file('token'), admin);
  const config = { providers: [], groups: { mid: [] } }, hosts = [];
  let gateway;
  t.after(async () => {
    if (gateway) await close(gateway);
    await Promise.all(hosts.map(h => close(h.server)));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  for (const [i, kind] of kinds.entries()) {
    const id = 'p' + i, model = 'm' + i;
    const h = { calls: [], secret: randomUUID(), respond: (res) => json(res, {
      content: reply, usage: kind === 'openai' ? { prompt_tokens: 12, completion_tokens: 4 } : { input_tokens: 12, output_tokens: 4 }
    }) };
    h.server = http.createServer(async (req, res) => {
      if (req.method === 'GET') {
        h.probeCalls = (h.probeCalls || 0) + 1;
        h.probePath = req.url;
        h.probeAuthorized = kind === 'openai' ? req.headers.authorization === 'Bearer ' + h.secret : req.headers['x-api-key'] === h.secret;
        return json(res, {}, h.probeStatus ?? 404);
      }
      const chunks = [];
      for await (const part of req) chunks.push(part);
      const bytes = Buffer.concat(chunks);
      const call = { url: req.url, headers: req.headers, body: JSON.parse(bytes), bytes };
      h.calls.push(call);
      h.respond(res, call);
    });
    const baseURL = await listen(h.server);
    hosts.push(h);
    config.providers.push({ id, kind, baseURL: baseURL + '/v1', keyFile: id + '.key', models: [model] });
    config.groups.mid.push(id + '/' + model);
    writeText(file(id + '.key'), h.secret);
  }
  const save = () => writeJson(file('gateway.json'), config);
  save();
  let base;
  async function restart() {
    if (gateway) await close(gateway);
    gateway = await startGateway({ dir, port: 0, ...options });
    base = 'http://127.0.0.1:' + gateway.address().port;
  }
  await restart();
  const raw = (url, method, headers, body) => send(base + url, method, headers, body);
  const manage = (method, id, body) => raw('/_vpsc/keys' + (id ? '/' + id : ''), method, { 'x-vpsc-token': admin }, body);
  async function issue(opts = {}) {
    const response = await manage('POST', '', { name: 'test', groups: ['mid'], ...opts });
    assert.equal(response.status, 201);
    return response.json();
  }
  const post = (key, kind = 'openai', body = {}, headers = {}) => raw(endpoint[kind], 'POST',
    { authorization: 'Bearer ' + key, ...headers },
    { messages: [{ role: 'user', content: prompt }], model: 'group/mid', ...body });
  const usage = () => fs.readFileSync(file('gateway-usage.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  async function uploading(key) {
    const arrived = once(gateway, 'request');
    const client = http.request(base + endpoint.openai, { method: 'POST', headers: { authorization: 'Bearer ' + key } });
    client.on('error', () => { /* 上传过程中取消会关闭连接 */ });
    client.write('{"model":');
    await arrived;
    return client;
  }
  const status = async () => (await raw('/_vpsc/status', 'GET', { 'x-vpsc-token': admin })).json();
  return { status, dir, file, read, hosts, save, config, restart, reload: () => gateway.reload(), raw, manage, issue, post, usage, admin, prompt, reply, uploading };
}

for (const kind of Object.keys(endpoint)) for (const stream of [false, true]) {
  test(kind + (stream ? ' SSE 分块转发和记账' : ' JSON 转发和记账'), async t => {
    const other = kind === 'openai' ? 'anthropic' : 'openai';
    const g = await setup(t, [other, kind]), { key, id } = await g.issue({ runId: 'r1', issueId: 65 });
    const host = g.hosts[1];
    const fullUsage = kind === 'openai'
      ? { prompt_tokens: 1035, prompt_tokens_details: { cached_tokens: 1024 }, completion_tokens: 7 }
      : { input_tokens: 11, cache_read_input_tokens: 924, cache_creation_input_tokens: 100, output_tokens: 7 };
    const chunk = data => 'data: ' + JSON.stringify(data) + '\r\n\r\n';
    const wire = stream ? (kind === 'openai'
      ? chunk({ choices: [g.reply] }) + chunk({ usage: fullUsage }) + 'data: [DONE]\n\n'
      : chunk({ type: 'message_start', message: { usage: { ...fullUsage, output_tokens: 1 } } }) +
        chunk({ type: 'message_delta', usage: { output_tokens: 7 } }))
      : JSON.stringify({ content: g.reply, usage: fullUsage });
    host.respond = res => {
      res.writeHead(200, { 'content-type': stream ? 'text/event-stream' : 'application/json' });
      res.write(wire.slice(0, 9));
      setImmediate(() => res.end(wire.slice(9)));
    };
    const response = await g.post(key, kind, { stream }, { 'x-api-key': key, 'anthropic-version': 'v', 'anthropic-beta': 'b' });
    assert.equal(response.status, 200);
    assert.ok(await response.text() === wire);
    assert.equal(g.hosts[0].calls.length, 0);
    const [{ url, headers, body }] = host.calls;
    assert.equal(url, endpoint[kind]);
    assert.equal(body.model, 'm1');
    assert.ok(body.messages[0].content === g.prompt);
    assert.ok(!Object.values(headers).some(v => v.includes(key)));
    assert.ok(kind === 'openai' ? headers.authorization === 'Bearer ' + host.secret : headers['x-api-key'] === host.secret);
    if (kind === 'anthropic') assert.deepEqual([headers['anthropic-version'], headers['anthropic-beta']], ['v', 'b']);
    if (stream && kind === 'openai') assert.equal(body.stream_options.include_usage, true);
    const [r] = g.usage();
    assert.deepEqual([r.keyId, r.group, r.provider, r.model, r.runId, r.issueId, r.attempts, r.status],
      [id, 'mid', 'p1', 'm1', 'r1', 65, 1, 200]);
    assert.deepEqual([r.input, r.output, r.cacheRead, r.cacheWrite], kind === 'openai' ? [11, 7, 1024, 0] : [11, 7, 924, 100]);
    const cached = kind === 'openai' ? 1024 : 924;
    const stats = { inputTotal: 1035, cacheRead: cached, cacheHitRate: cached / 1035 };
    assert.equal(r.channel, 'gateway');
    assert.equal(r.inputTotal, 1035);
    assert.equal(r.cacheHitRate, stats.cacheHitRate);
    const auth = { 'x-vpsc-token': g.admin };
    const usage = await (await g.raw('/_vpsc/usage?runId=r1', 'GET', auth)).json();
    assert.equal(usage.channel, 'gateway');
    assert.deepEqual(usage.byModel, { m1: stats });
    assert.equal(usage.cacheHitRate, stats.cacheHitRate);
    assert.equal(usage.providers.p1.cacheHitRate, stats.cacheHitRate);
    assert.deepEqual((await g.status()).daily.byModel, usage.byModel);
    const trace = await (await g.raw('/_vpsc/trace?runId=r1', 'GET', auth)).json();
    assert.equal(trace.rows[0].cacheHitRate, stats.cacheHitRate);
    assert.equal(trace.summary.cacheHitRate, stats.cacheHitRate);
    const stored = ['gateway-usage.jsonl', 'gateway-keys.json', 'gateway-state.json'].map(n => fs.readFileSync(g.file(n), 'utf8')).join('');
    for (const value of [g.prompt, g.reply, key, g.admin, ...g.hosts.map(h => h.secret)]) assert.ok(!stored.includes(value));
    if (process.platform !== 'win32') assert.equal(fs.statSync(g.file('gateway-keys.json')).mode & 0o777, 0o600);
  });
}

test('缓存命中率按实际模型先加输入再相除，输出不计，没输入时无比率', () => {
  const sum = core.summary();
  assert.equal(sum.cacheHitRate, null);
  core.addRow(sum, { model: 'a', provider: 'p', input: 1, cacheRead: 9, output: 2000 });
  core.addRow(sum, { model: 'a', provider: 'q', input: 50, cacheWrite: 40, cacheRead: 0 });
  core.addRow(sum, { model: 'b', provider: 'q', input: 0, cacheRead: 100 });
  core.addRow(sum, { model: 'c', provider: 'p', output: 1 });
  assert.deepEqual(sum.byModel.a, { cacheRead: 9, inputTotal: 100, cacheHitRate: 0.09 });
  assert.deepEqual(sum.byModel.b, { cacheRead: 100, inputTotal: 100, cacheHitRate: 1 });
  assert.equal(sum.inputTotal, 200);
  assert.equal(sum.cacheHitRate, 109 / 200);
  assert.equal(sum.tokens, 2201);
  assert.equal(sum.providers.p.cacheHitRate, 0.9);
  assert.equal(sum.providers.q.cacheHitRate, 100 / 190);
  assert.equal(core.cacheStats({ input: 24, cacheRead: 0 }).cacheHitRate, 0);
  assert.equal(core.cacheStats({ cacheWrite: 1 }).cacheHitRate, 0);
  assert.deepEqual(core.cacheStats({ cacheRead: -1 }, sum.byModel.b), sum.byModel.b);
  const byModel = {};
  for (const name of ['__proto__', 'constructor', 'toString', 'https://internal', 'sk-bogusExample']) {
    core.addModelCache(byModel, name, { input: 20, cacheRead: 4 });
  }
  assert.deepEqual(byModel, {});
});

test('Anthropic 转发只换顶层模型名，系统规矩、工具、缓存标记和历史逐字节不变', async t => {
  const g = await setup(t, ['anthropic', 'anthropic']), { key } = await g.issue();
  const raw = String.raw` {
    "system" : [{"type":"text","text":"中文\u89c4矩\n\"model\": \"group/mid\"","cache_control":{"type":"ephemeral"}}],
    "tools": [{"name":"check","description":"看 } 和 [","input_schema":{"type":"object",
       "properties":{"10":{"type":"integer"},"2":{"type":"string"},"model":{"type":"string"}}}}],
    "messages" : [
      {"role":"user","content":"核对一下"},
      {"role":"assistant","content":[{"type":"tool_use","id":"tool_1","name":"check","input":{"model":"group/mid","10":9007199254740993}}]},
      {"role":"user","content":[{"type":"tool_result","tool_use_id":"tool_1","content":"好\\","cache_control":{"type":"ephemeral"}}]}
    ],
    "m\u006fdel" : "group\/mid", "max_tokens": 1024, "temperature": 1.00e-2
  }
`;
  g.hosts[0].respond = res => json(res, {}, 503);
  const response = await g.raw(endpoint.anthropic, 'POST', { 'x-api-key': key }, Buffer.from(raw));
  assert.equal(response.status, 200);
  for (const [i, h] of g.hosts.entries()) {
    assert.deepEqual(h.calls[0].bytes, Buffer.from(raw.replace('"group\\/mid"', '"m' + i + '"')));
  }
});

test('OpenAI 流式转发只换顶层模型名并打开用量，其余字节不变', async t => {
  const g = await setup(t, ['openai']), { key } = await g.issue();
  g.hosts[0].respond = res => res.end('data: [DONE]\n\n');
  const raw = String.raw`{
    "messages": [ {"role":"system", "content":"保留\u0020原文"}, {"role":"user","content":"查进展😀"},
      {"role":"assistant","tool_calls":[{"id":"call_1","type":"function","function":{"name":"status","arguments":"{\"model\":\"inner\"}"}}]},
      {"role":"tool","tool_call_id":"call_1","content":"[\"}\",\"\\\"\"]"} ],
    "tools": [{"type":"function","function":{"name":"status","parameters":{"type":"object","properties":{"model":{"type":"string"}}}}}],
    "stream": true, "stream_options" : OPTIONS, "model"  : "group/mid", "top_p": 9e-1
  }`;
  for (const [before, after] of [
    ['{ "include_usage" : false, "include_obfuscation": false }', '{ "include_usage" : true, "include_obfuscation": false }'],
    [String.raw`{ "incl\u0075de_usage" : true }`, String.raw`{ "incl\u0075de_usage" : true }`],
    ['{"include_obfuscation":false}', '{"include_obfuscation":false,"include_usage":true}'],
    ['{}', '{"include_usage":true}'],
    ['null', '{"include_usage":true}'],
  ]) {
    const response = await g.raw(endpoint.openai, 'POST', { authorization: 'Bearer ' + key }, Buffer.from(raw.replace('OPTIONS', before)));
    assert.equal(response.status, 200);
    assert.deepEqual(g.hosts[0].calls.at(-1).bytes, Buffer.from(raw.replace('OPTIONS', after).replace('"group/mid"', '"m0"')));
  }
  const withoutOptions = raw.replace('"stream_options" : OPTIONS, ', '') + '\r\n  ';
  const r = await g.raw(endpoint.openai, 'POST', { authorization: 'Bearer ' + key }, Buffer.from(withoutOptions));
  assert.equal(r.status, 200);
  assert.deepEqual(g.hosts[0].calls.at(-1).bytes,
    Buffer.from(withoutOptions.replace('"group/mid"', '"m0"').replace('}\r\n', ',"stream_options":{"include_usage":true}}\r\n')));
});

test('模型原名和路由名相同时连转义也保留，非流式不改用量选项', async t => {
  const g = await setup(t, ['openai']);
  g.config.providers[0].models = ['group/mid'];
  g.config.groups.mid = ['p0/group/mid'];
  g.save();
  await g.restart();
  const { key } = await g.issue();
  const raw = Buffer.from(String.raw` { "model" : "group\/mid", "stream":false,
    "stream_options":{"include_usage":false}, "messages":[{"role":"user","content":"保持原文 🚀"}] } `);
  const r = await g.raw(endpoint.openai, 'POST', { authorization: 'Bearer ' + key }, raw);
  assert.equal(r.status, 200);
  assert.deepEqual(g.hosts[0].calls[0].bytes, raw);
});

test('OpenAI 流式请求中非对象 stream_options、重名路由或计量字段、非法 UTF-8 恢复改前容忍行为', async t => {
  const g = await setup(t, ['openai']), { key } = await g.issue();
  g.hosts[0].respond = res => res.end('data: [DONE]\n\n');
  const raw = String.raw`{"messages":[{"role":"user","content":"保留\u0020原文"}],"stream":true,"stream_options":OPTIONS,"model":"group/mid"}`;
  for (const badOpt of ['""', '123', '0', 'false', 'true', '[]', 'null']) {
    const res = await g.raw(endpoint.openai, 'POST', { authorization: 'Bearer ' + key }, Buffer.from(raw.replace('OPTIONS', badOpt)));
    assert.equal(res.status, 200, badOpt);
    assert.deepEqual(g.hosts[0].calls.at(-1).bytes, Buffer.from(raw.replace('OPTIONS', '{"include_usage":true}').replace('"group/mid"', '"m0"')));
  }
  // 非空字符串、数组：和改前 `{ ...body.stream_options, include_usage: true }` 再 JSON.stringify 的结果逐字节相同
  for (const badOpt of ['"abc"', '[7,"x"]']) {
    const res = await g.raw(endpoint.openai, 'POST', { authorization: 'Bearer ' + key }, Buffer.from(raw.replace('OPTIONS', badOpt)));
    assert.equal(res.status, 200, badOpt);
    const body = JSON.parse(raw.replace('OPTIONS', badOpt));
    const before = JSON.stringify({ ...body, model: 'm0', stream_options: { ...body.stream_options, include_usage: true } });
    assert.deepEqual(g.hosts[0].calls.at(-1).bytes, Buffer.from(before), badOpt);
  }
  for (const extra of [String.raw`"m\u006fdel":"wrong"`, '"stream":false',
    '"stream_options":{"include_usage":true,"include_usage":false}', '"stream_options":{},"stream_options":{}']) {
    const dup = '{' + extra + ',"model":"group/mid","stream":true,"messages":[]}';
    const res = await g.raw(endpoint.openai, 'POST', { authorization: 'Bearer ' + key }, Buffer.from(dup));
    assert.equal(res.status, 200, extra);
    const call = g.hosts[0].calls.at(-1);
    assert.deepEqual(call.body, { model: 'm0', stream: true, messages: [], stream_options: { include_usage: true } });
    assert.ok(!call.bytes.toString('utf8').includes('"wrong"'), '重名键回退规范序列化后不能泄露被覆盖的旧值');
  }
  const badUtf8 = Buffer.concat([Buffer.from('{"model":"group/mid","prompt":"'), Buffer.from([0xc0]), Buffer.from('"}')]);
  g.hosts[0].respond = res => json(res, { content: g.reply, usage: { prompt_tokens: 10, completion_tokens: 2 } });
  const r = await g.raw(endpoint.openai, 'POST', { authorization: 'Bearer ' + key }, badUtf8);
  assert.equal(r.status, 200);
  assert.deepEqual(g.hosts[0].calls.at(-1).body, { model: 'm0', prompt: '\ufffd' });
});

test('极大用量 1e308 溢出时 cacheStats 不覆盖行里原有的 cacheRead 真实值', async t => {
  const g = await setup(t, ['anthropic']), { key } = await g.issue({ runId: 'huge-1' });
  g.hosts[0].respond = res => json(res, {
    content: g.reply,
    usage: { input_tokens: 1e308, cache_read_input_tokens: 1e308, cache_creation_input_tokens: 0, output_tokens: 5 },
  });
  assert.equal((await g.post(key, 'anthropic')).status, 200);
  const [row] = g.usage();
  assert.equal(row.input, 1e308);
  assert.equal(row.cacheRead, 1e308);
  assert.equal(row.inputTotal, 0);
  assert.equal(row.cacheHitRate, null);
  const tr = await (await g.raw('/_vpsc/trace?runId=huge-1', 'GET', { 'x-vpsc-token': g.admin })).json();
  assert.equal(tr.rows[0].cacheRead, 1e308);
  assert.equal(tr.rows[0].cacheHitRate, null);
  assert.ok(require('../gateway-trace.js').valid(tr));
});

test('上游缓存读取数大于提示总数时命中率封顶 100% 并在时间线记 cacheClamped: true；实测 100% 不记', async t => {
  const g = await setup(t, ['openai']), { key } = await g.issue({ runId: 'clamp-1' });
  const auth = { 'x-vpsc-token': g.admin };
  // JSON 非流式：cached_tokens > prompt_tokens
  g.hosts[0].respond = res => json(res, {
    content: g.reply,
    usage: { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 150 }, completion_tokens: 5 },
  });
  assert.equal((await g.post(key, 'openai', { stream: false })).status, 200);
  // SSE 流式：cached_tokens > prompt_tokens
  g.hosts[0].respond = res => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: {"usage":{"prompt_tokens":80,"prompt_cache_hit_tokens":120,"completion_tokens":3}}\n\ndata: [DONE]\n\n');
  };
  const stream = await g.post(key, 'openai', { stream: true });
  assert.equal(stream.status, 200);
  // 收到响应头时尚未结算，读完流后才能查这笔账。
  assert.match(await stream.text(), /data: \[DONE\]\n\n$/);
  const [r1, r2] = g.usage();
  assert.equal(r1.cacheHitRate, 1);
  assert.equal(r1.cacheClamped, true);
  assert.equal(r2.cacheHitRate, 1);
  assert.equal(r2.cacheClamped, true);
  const tr = await (await g.raw('/_vpsc/trace?runId=clamp-1', 'GET', auth)).json();
  assert.equal(tr.rows[0].cacheHitRate, 1);
  assert.equal(tr.rows[0].cacheClamped, true);
  assert.equal(tr.rows[1].cacheHitRate, 1);
  assert.equal(tr.rows[1].cacheClamped, true);
  assert.equal(tr.summary.cacheHitRate, 1);
  assert.equal(tr.summary.cacheClamped, true);
  assert.ok(require('../gateway-trace.js').valid(tr));

  // 实测 100%（cached_tokens === prompt_tokens）：不标 cacheClamped
  const { key: key2 } = await g.issue({ runId: 'exact-100' });
  g.hosts[0].respond = res => json(res, {
    content: g.reply,
    usage: { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 100 }, completion_tokens: 5 },
  });
  assert.equal((await g.post(key2, 'openai', { stream: false })).status, 200);
  const tr2 = await (await g.raw('/_vpsc/trace?runId=exact-100', 'GET', auth)).json();
  assert.equal(tr2.rows[0].cacheHitRate, 1);
  assert.equal(tr2.rows[0].cacheClamped, undefined);
  assert.equal(tr2.summary.cacheHitRate, 1);
  assert.equal(tr2.summary.cacheClamped, undefined);
  assert.ok(require('../gateway-trace.js').valid(tr2));
});

for (const status of [429, 503, 402, 0]) test('首字节前切换 ' + status, async t => {
  const g = await setup(t), { key } = await g.issue();
  g.hosts[0].respond = res => status ? json(res, {}, status) : res.destroy();
  assert.equal((await g.post(key)).status, 200);
  assert.deepEqual(g.hosts.map(h => h.calls.length), [1, 1]);
  assert.equal(g.usage()[0].attempts, 2);
});

for (const kind of ['openai', 'anthropic']) test(kind + ' 在最终 usage 前主动断流仍扣输入、已转发字节及套餐预算', async t => {
  const g = await setup(t, [kind], { memoryOnly: true });
  const p = g.config.providers[0];
  p.plan = plan({ offPeakMult: 1 });
  p.prices = { m0: { input: 1, output: 2, cacheRead: 0.5 } };
  g.save(); await g.restart();
  const { key } = await g.issue({ tokenBudget: 30 });
  const start = kind === 'openai' ? '' : 'data: {"type":"message_start","message":{"usage":{"input_tokens":70,"cache_read_input_tokens":8,"output_tokens":1}}}\n\n';
  const wire = start + 'data: ' + JSON.stringify({ delta: '回复'.repeat(50) }) + '\n\n';
  const host = g.hosts[0];
  host.respond = res => res.write(wire);
  const response = await g.post(key, kind, { stream: true });
  const reader = response.body.getReader();
  let received = 0;
  while (received < Buffer.byteLength(wire)) received += (await reader.read()).value.length;
  const append = fs.appendFileSync;
  const recorded = new Promise(resolve => t.mock.method(fs, 'appendFileSync', (...args) => {
    const result = append(...args);
    if (typeof args[1] === 'string' && args[1].includes('"errKind"')) resolve();
    return result;
  }));
  await reader.cancel();
  await recorded;
  const [r] = g.usage();
  const input = start ? 70 : Math.ceil(host.calls[0].bytes.length / 4), cached = start ? 8 : 0;
  const output = Math.ceil(received / 4);
  assert.deepEqual([r.status, r.estimated, r.input, r.cacheRead, r.output, r.tokens],
    [499, true, input, cached, output, input + cached + output]);
  assert.equal(r.amount, (input + 0.5 * cached + 2 * output) / 1e6);
  assert.equal(r.points, (input * 4.6 + cached * 1.1 + output * 16) / 10000);
  assert.equal((await g.post(key, kind)).status, 429);
  assert.equal(host.calls.length, 1);
});

test('上游提前 EOF 按字节估算，收到最终用量后断流保留精确账目', async t => {
  const g = await setup(t, ['openai'], { memoryOnly: true });
  const { key } = await g.issue();
  const data = 'data: {"choices":["你好"]}\n\n';
  for (const tail of ['', 'data: {"usage":{"prompt_tokens":2,"completion_tokens":1}}\n\n']) {
    g.hosts[0].respond = res => res.end(data + tail);
    assert.equal(await (await g.post(key, 'openai', { stream: true })).text(), data + tail);
  }
  const [partial, full] = g.usage();
  assert.equal(partial.input, Math.ceil(g.hosts[0].calls[0].bytes.length / 4));
  assert.equal(partial.output, Math.ceil(Buffer.byteLength(data) / 4));
  assert.deepEqual([full.tokens, full.estimated], [3, undefined]);
});

test('流式估算不把保活当回复，正文前的零用量也不能让后续回复免费', () => {
  const usage = core.blankUsage(), parser = core.sseUsage(usage, 'openai');
  let sent = 0;
  function send(data) {
    sent += Buffer.byteLength(parser.push(Buffer.from('data: ' + JSON.stringify(data) + '\n\n')));
  }
  send({ type: 'ping' });
  send({ usage: { prompt_tokens: 0, completion_tokens: 0 } });
  assert.equal(parser.estimate(90, sent, true), false);
  assert.deepEqual(usage, core.blankUsage());
  send({ choices: [{ delta: { content: '真实回复' } }] });
  assert.equal(parser.estimate(90, sent, true), true);
  assert.deepEqual(usage, { ...core.blankUsage(), input: 23, output: Math.ceil(sent / 4) });
});

test('上游首字节后断流只交付错误', async t => {
  const g = await setup(t), { key } = await g.issue();
  let upstream;
  g.hosts[0].respond = res => {
    upstream = res;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"usage":{"prompt_tokens":14}}\n\n');
  };
  const response = await g.post(key, 'openai', { stream: true });
  const reader = response.body.getReader();
  let data = '';
  while (!data.includes('prompt_tokens')) data += Buffer.from((await reader.read()).value);
  upstream.destroy();
  for (;;) { const part = await reader.read(); if (part.done) break; data += Buffer.from(part.value); }
  assert.match(data, /data: \{"error":/);
  assert.equal(g.hosts[1].calls.length, 0);
  assert.deepEqual([g.usage()[0].status, g.usage()[0].input, g.usage()[0].errKind], [502, 14, 'upstream']);
});

for (const kind of Object.keys(endpoint)) test(kind + ' 保活后能切换、全部失败按协议收尾', async t => {
  const g = await setup(t, [kind, kind], { keepaliveMs: 5 });
  const { key } = await g.issue();
  const first = new Promise(resolve => { g.hosts[0].respond = resolve; });
  g.hosts[1].respond = res => res.end('data: {}\n\n');
  const response = await g.post(key, kind, { stream: true });
  const reader = response.body.getReader();
  assert.match(Buffer.from((await reader.read()).value).toString(), /^:/);
  json(await first, {}, 503);
  let rest = '';
  for (;;) { const p = await reader.read(); if (p.done) break; rest += Buffer.from(p.value); }
  assert.match(rest, /data: \{\}/);
  const second = new Promise(resolve => { g.hosts[1].respond = resolve; });
  const failure = await g.post(key, kind, { stream: true });
  json(await second, {}, 503);
  const failed = await failure.text();
  assert.match(failed, kind === 'anthropic' ? /event: error/ : /data: \{"error":/);
});

test('400 原样返回', async t => {
  const g = await setup(t), { key } = await g.issue();
  g.hosts[0].respond = res => json(res, { error: 'invalid field' }, 400);
  const r = await g.post(key);
  assert.equal(r.status, 400);
  assert.equal(await r.text(), '{"error":"invalid field"}');
  assert.deepEqual(g.hosts.map(h => h.calls.length), [1, 0]);
  assert.deepEqual(g.read('gateway-state.json').cooldowns, {});
});

test('分类、独立退避计数、Retry-After、冷却全满只选最快的', () => {
  for (const { status, body, type } of samples) assert.equal(core.failureType(status, body), type);
  function durations(type, count, retry) {
    let state;
    return Array.from({ length: count }, () => {
      state = core.cooldown(state, type, retry, 0);
      return state.until / 1000;
    });
  }
  assert.deepEqual(durations('balance', 7), [1800, 7200, 28800, 86400, 259200, 604800, 604800]);
  assert.deepEqual(durations('rate', 7), [60, 120, 240, 480, 960, 1800, 1800]);
  assert.deepEqual(durations('other', 6), [60, 120, 240, 480, 600, 600]);
  assert.deepEqual(durations('overload', 2), [45, 45]);
  assert.deepEqual(durations('rate', 1, '4000'), [3600]);
  assert.deepEqual(durations('rate', 1, new Date(15000).toUTCString()), [15]);
  assert.equal(core.cooldown(null, 'auth', null, 0).needsAttention, true);
  assert.deepEqual(durations('auth', 1), [3600]);
  const first = core.cooldown(null, 'balance', null, 0);
  assert.equal(core.cooldown(core.cooldown(first, 'overload', null, 0), 'balance', null, 0).until, 7200000);
});

test('重启后余额档和预算还在，成功后重置', async t => {
  const g = await setup(t), { key } = await g.issue({ tokenBudget: 33 });
  g.hosts[0].respond = res => json(res, {}, 402);
  await g.post(key);
  await g.restart();
  assert.equal((await g.post(key)).status, 200);
  assert.deepEqual(g.hosts.map(h => h.calls.length), [1, 2]);
  g.hosts[0].respond = res => json(res, { usage: { prompt_tokens: 1 } });
  await g.post(key, 'openai', { model: 'p0/m0' });
  assert.equal((await g.post(key)).status, 429);
  assert.deepEqual(g.read('gateway-state.json').cooldowns, {});
});

test('缓存粘连和原地重试', async t => {
  const g = await setup(t), { key } = await g.issue();
  g.hosts[0].respond = res => { res.writeHead(429, { 'retry-after': '0' }); res.end(); };
  g.hosts[1].respond = res => json(res, { usage: { prompt_tokens: 1024, prompt_tokens_details: { cached_tokens: 1024 } } });
  await g.post(key);
  g.hosts[1].respond = res => json(res, {}, 503);
  g.hosts[0].respond = res => json(res, {});
  let release;
  const waiting = new Promise(ready => t.mock.method(require('node:timers/promises'), 'setTimeout', ms => {
    assert.equal(ms, 1000);
    return new Promise(resolve => { release = resolve; ready(); });
  }));
  const retry = g.post(key);
  await waiting;
  assert.deepEqual(g.hosts.map(h => h.calls.length), [1, 2]);
  release();
  assert.equal((await retry).status, 200);
  assert.deepEqual(g.hosts.map(h => h.calls.length), [2, 3]);
  assert.equal(g.usage()[1].attempts, 3);
});

test('敏感 key 的组、直连和模型列表均排除免费上游，限制组的权限', async t => {
  const g = await setup(t);
  g.config.providers[0].free = true;
  g.config.groups.light = ['p0/m0'];
  g.save();
  await g.restart();
  const { key } = await g.issue({ sensitive: true });
  const models = await (await g.raw('/v1/models', 'GET', { 'x-api-key': key })).json();
  assert.deepEqual(models.data.map(m => m.id).sort(), ['group/mid', 'p1/m1']);
  for (const model of ['group/light', 'p0/m0']) assert.equal((await g.post(key, 'openai', { model })).status, 403);
  assert.equal((await g.post(key)).status, 200);
  assert.deepEqual(g.hosts.map(h => h.calls.length), [0, 1]);
});

test('并发扣费、金额、吊销和到期', async t => {
  const g = await setup(t);
  g.config.providers[0].prices = { m0: { input: 1, output: 2 } };
  g.save();
  await g.restart();
  const { key, id } = await g.issue({ amountBudget: 0.00004 });
  const pending = [], respond = g.hosts[0].respond;
  g.hosts[0].respond = res => {
    pending.push(res);
    if (pending.length === 2) pending.forEach(r => respond(r));
  };
  const results = await Promise.all([g.post(key), g.post(key)]);
  assert.ok(results.every(r => r.status === 200));
  await g.restart();
  const budget = await g.post(key);
  assert.equal(budget.status, 429);
  assert.match(await budget.text(), /预算/);
  assert.equal(g.usage()[0].amount, 0.00002);
  const [account] = await (await g.manage('GET')).json();
  assert.deepEqual([account.usedAmount, account.usedTokens], [0.00004, 32]);
  await g.manage('DELETE', id);
  const revoked = await g.post(key);
  assert.equal(revoked.status, 401);
  assert.match(await revoked.text(), /吊销/);
  const expired = await g.post((await g.issue({ expiresAt: Date.now() - 1 })).key);
  assert.equal(expired.status, 401);
  assert.match(await expired.text(), /到期|过期/);
  assert.ok(!(await (await g.manage('GET')).text()).includes(key));
  assert.deepEqual(g.hosts.map(h => h.calls.length), [2, 0]);
});

test('回环、Origin、管理口令、坏配置和缺失 key', async t => {
  const g = await setup(t), { key } = await g.issue();
  assert.equal((await g.raw('/_vpsc/keys', 'GET', {})).status, 401);
  assert.equal((await g.raw('/_vpsc/keys', 'GET', { 'x-vpsc-token': g.admin, origin: '' })).status, 403);
  fs.unlinkSync(g.file('p0.key'));
  await g.restart();
  assert.equal((await g.post(key)).status, 200);
  assert.match((await g.status()).providers.p0.disabled, /文件无效或权限不符/);
  assert.equal((await g.status()).providers.p0.loaded, false);
  assert.deepEqual(g.hosts.map(h => h.calls.length), [0, 1]);
  writeText(g.file('gateway.json'), '{');
  await g.restart();
  const bad = await g.post(key);
  assert.equal(bad.status, 503);
  assert.match(await bad.text(), /网关还没配置上游/);
});

test('只选最快恢复的同协议候选，粘连有容量、时间和 key 边界', () => {
  const list = ['openai', 'anthropic', 'openai'].map((kind, i) => ({ provider: { id: 'p' + i, origin: 'https://p' + i, kind }, ref: 'p' + i }));
  const cooling = { p0: { until: 30 }, p1: { until: 10 }, p2: { until: 20 } };
  assert.deepEqual(core.candidates(list, 'openai', cooling, 'p0', 1), [list[2]]);
  const cache = new Map(), u = { cacheWrite: 1023, cacheRead: 1 };
  const first = [{ role: 'system', content: 's' }, { role: 'user', content: 'a' }];
  const id = core.sessionId('k', 'mid', '', first);
  assert.equal(id, core.sessionId('k', 'mid', '', [...first, { role: 'user', content: 'b' }]));
  assert.notEqual(id, core.sessionId('k2', 'mid', '', first));
  assert.equal(core.sessionId('k', 'mid', 's1', []), core.sessionId('k', 'mid', 's1', first));
  core.remember(cache, id, 'p0', u, 1);
  assert.equal(core.affinity(cache, id, 3600000), 'p0');
  assert.equal(core.affinity(cache, id, 3600001), null);
  for (let i = 0; i < 4096; i++) core.remember(cache, i, 'p0', u, i);
  assert.equal(cache.size, 4096);
  assert.ok(!cache.has(id));
  core.remember(cache, 1, 'p0', { cacheRead: 1023, cacheWrite: 0 }, 5000);
  assert.ok(!cache.has(1));
});

// 只接管网关的指定时限。每次等 HTTP 读到目标阶段再推进时间，兼容 Node 18。
function deadlines(t, ...durations) {
  const armed = new EventEmitter(), pending = new Map();
  const set = global.setTimeout, clear = global.clearTimeout;
  let now = 0;
  t.mock.method(global, 'setTimeout', (fn, ms, ...args) => {
    if (!durations.includes(ms)) return set(fn, ms, ...args);
    const handle = {};
    pending.set(handle, { at: now + ms, fn });
    armed.emit(String(ms));
    return handle;
  });
  t.mock.method(global, 'clearTimeout', handle => { if (!pending.delete(handle)) clear(handle); });
  return { armed: ms => once(armed, String(ms)), tick(ms) {
    now += ms;
    for (const [handle, timer] of pending) if (timer.at <= now) { pending.delete(handle); timer.fn(); }
  } };
}

test('响应头超时能切换，已有响应头但迟迟没有正文受整组时限约束', async t => {
  const headerMs = 60000, groupMs = 540000;
  const g = await setup(t, undefined, { headerMs, groupMs, keepaliveMs: 5 });
  const { key } = await g.issue(), clock = deadlines(t, headerMs, groupMs);
  const arrived = new Promise(resolve => { g.hosts[0].respond = resolve; });
  const first = g.post(key);
  await arrived;
  clock.tick(headerMs);
  assert.equal((await first).status, 200);
  assert.deepEqual(g.hosts.map(h => h.calls.length), [1, 1]);
  const headers = new Promise(resolve => { g.hosts[1].respond = res => { res.flushHeaders(); resolve(); }; });
  const r = await g.post(key, 'openai', { stream: true });
  await headers;
  clock.tick(groupMs);
  assert.match(await r.text(), /整组等待超时/);
  assert.deepEqual(g.usage().map(r => [r.attempts, r.status]), [[2, 200], [1, 504]]);
});

for (const stream of [true, false]) test((stream ? 'SSE' : 'JSON') + ' 首块后只受空闲时限约束', async t => {
  const groupMs = 3000, idleMs = 1200;
  const g = await setup(t, undefined, { groupMs, idleMs });
  const { key } = await g.issue(), clock = deadlines(t, groupMs, idleMs);
  for (const stall of [false, true]) {
    let reply;
    const first = clock.armed(idleMs);
    g.hosts[0].respond = res => { reply = res; res.write(stream ? 'data: {}\n\n' : '{'); };
    const pending = g.post(key, 'openai', { stream });
    await first;
    for (let i = 0; i < 4; i++) {
      clock.tick(1000);
      const received = clock.armed(idleMs);
      reply.write(stream ? ': ping\n\n' : ' ');
      await received;
    }
    if (stall) clock.tick(idleMs + 1);
    else reply.end(stream ? 'data: [DONE]\n\n' : '}');
    const response = await pending, body = await response.text();
    assert.equal(response.status, stream || !stall ? 200 : 502);
    if (stall) assert.match(body, /上游回复中断/);
    else assert.ok(stream ? body.includes('[DONE]') : !!JSON.parse(body));
  }
  assert.deepEqual(g.usage().map(row => [row.status, row.attempts]), [[200, 1], [502, 1]]);
  assert.equal(g.hosts[1].calls.length, 0);
});

test('保留 120 天、截断的待记账行恢复一次、网关心跳过期才报警', async t => {
  const g = await setup(t), { key } = await g.issue();
  await g.post(key);
  const now = Date.now(), [row] = g.usage();
  const ledger = g.read('gateway-keys.json');
  ledger.pending = row;
  ledger.keys[0].usedTokens = row.tokens + 3; // 旧版已清过的三枚 token 只有累计值
  ledger.keys[0].usedAmount = 0;
  writeJson(g.file('gateway-keys.json'), ledger);
  const old = JSON.stringify({ t: now - 121 * 86400e3 }) + '\n';
  writeText(g.file('gateway-usage.jsonl'), old + JSON.stringify(row).slice(0, 20));
  await g.restart();
  assert.deepEqual(g.usage(), [row]);
  writeJson(g.file('gateway-keys.json'), ledger);
  await g.restart();
  assert.deepEqual(g.usage(), [row]);
  assert.equal((await (await g.manage('GET')).json())[0].usedTokens, row.tokens + 3);
  const judge = beats({ CONF_DIR: g.dir }).judge;
  const at = g.read('gateway-state.json').checkedAt;
  const alarm = ms => judge({ now: at + ms }).some(w => w.id === 'gateway');
  assert.equal(alarm(600000), false);
  assert.equal(alarm(600001), true);
  fs.unlinkSync(g.file('gateway.json'));
  assert.equal(alarm(600001), false);
  await g.restart();
  assert.equal((await g.raw('/v1/models', 'GET', {})).status, 503);
});

test('配置明确指定的 API key 才能使用，同源账号不能轮换', { skip: process.platform === 'win32' && 'Windows 普通账户建不了符号链接' }, async t => {
  const g = await setup(t);
  const [a, b] = g.config.providers;
  b.baseURL = a.baseURL;
  g.config.providers.push({ ...a, id: 'bad', kind: 'unknown' });
  g.save();
  await g.restart();
  const { key } = await g.issue();
  assert.deepEqual(Object.keys(g.read('gateway-state.json').disabled).sort(), ['bad']);
  g.hosts[0].respond = res => json(res, {}, 402);
  assert.equal((await g.post(key)).status, 503);
  assert.equal((await g.post(key)).status, 503);
  assert.deepEqual(g.hosts.map(h => h.calls.length), [2, 0]);
  assert.ok(g.hosts[0].calls.every(call => call.headers.authorization === 'Bearer ' + g.hosts[0].secret));
  // 测试目录里模拟登录文件链接，放普通单行内容确保真正拒绝了路径。
  fs.mkdirSync(g.file('.codex'));
  writeText(g.file('.codex/auth.json'), randomUUID());
  fs.symlinkSync(g.file('.codex/auth.json'), g.file('alias'));
  a.keyFile = 'alias';
  g.save();
  await g.restart();
  assert.match((await g.status()).providers.p0.disabled, /文件无效或权限不符/);
  assert.equal((await g.status()).providers.p0.loaded, false);
  if (process.platform !== 'win32') {
    fs.chmodSync(g.file('p1.key'), 0o644);
    await g.restart();
    assert.equal((await g.post(key)).status, 503);
  }
});

test('请求体上限、未知模型原文不落账、未授权不转发', async t => {
  const g = await setup(t), { key } = await g.issue();
  const r = await g.post(key, 'openai', {}, { 'content-length': String(20 * 1024 * 1024 + 1) });
  assert.equal(r.status, 413);
  assert.equal((await g.post(key, 'openai', { model: g.prompt })).status, 403);
  assert.equal((await g.post(randomUUID())).status, 401);
  assert.deepEqual(g.hosts.map(h => h.calls.length), [0, 0]);
  assert.ok(!JSON.stringify(g.usage()).includes(g.prompt));
});

test('上游换文案、成功状态夹带错误时仍记失败，正文开始后不重放', async t => {
  const g = await setup(t), { key } = await g.issue();
  g.hosts[0].respond = res => json(res, { error: 'unrecognized problem' });
  const first = await g.post(key);
  assert.equal(first.status, 502);
  assert.equal(g.read('gateway-state.json').cooldowns.p0.type, 'other');
  g.hosts[1].respond = res => res.end('data: {"error":{"message":"credit balance is too low"}}\n\n');
  const second = await g.post(key, 'openai', { stream: true });
  assert.equal((await second.text()).split('data:').length, 2);
  assert.equal(g.read('gateway-state.json').cooldowns.p1.type, 'balance');
  assert.deepEqual(g.usage().map(r => [r.status, r.attempts]), [[502, 1], [502, 1]]);
});

test('状态文件链接不能读取或追加，配置错误日志不泄露原文', { skip: process.platform === 'win32' && 'Windows 普通账户建不了符号链接' }, async t => {
  const g = await setup(t), { key } = await g.issue();
  const logs = [];
  t.mock.method(console, 'error', (...args) => logs.push(args.join(' ')));
  const unrelated = g.file('unrelated'), usage = g.file('gateway-usage.jsonl');
  writeText(unrelated, g.prompt);
  fs.symlinkSync(unrelated, usage);
  assert.equal((await g.post(key)).status, 500);
  assert.ok(fs.readFileSync(unrelated, 'utf8') === g.prompt);
  fs.unlinkSync(usage);
  writeText(g.file('gateway.json'), '{' + g.prompt);
  await g.restart();
  assert.equal((await g.post(key)).status, 503);
  assert.ok(logs.length >= 2);
  for (const value of [key, g.admin, g.prompt, g.reply, ...g.hosts.map(h => h.secret)]) {
    assert.ok(!logs.join('\n').includes(value));
  }
});

test('北京时间日预算、上游额度、80% 和按单/按日汇总在重启后对账', async t => {
  let now = Date.parse('2026-11-29T15:59:00Z');
  t.mock.method(Date, 'now', () => now);
  const g = await setup(t);
  g.config.daily = { tokens: 40 };
  g.config.providers[0].daily = { amount: 0.000012 };
  g.config.providers[0].prices = { m0: { input: 1 } };
  g.save();
  await g.restart();
  const a = await g.issue({ runId: 'a', tokenBudget: 20 }), b = await g.issue({ runId: 'b' });
  const usage = async q => (await g.raw('/_vpsc/usage?' + q, 'GET', { 'x-vpsc-token': g.admin })).json();
  assert.equal((await g.raw('/_vpsc/usage?runId=a', 'GET', { authorization: 'Bearer ' + a.key })).status, 401);
  assert.equal((await g.post(a.key)).status, 200);
  assert.equal((await g.post(b.key)).status, 200);
  let state = g.read('gateway-state.json');
  assert.ok(state.daily.warning80 && state.daily.providers.p0.warning80 && state.keyWarnings[a.id]);
  const status = await g.status();
  assert.equal(status.providers.p0.daily.tokens, 16);
  assert.ok(status.providers.p0.warning80 && status.daily.warning80);
  assert.deepEqual(state.cooldowns, {});
  assert.deepEqual(g.hosts.map(h => h.calls.length), [1, 1]);
  await g.restart();
  assert.equal((await g.post(b.key)).status, 200);
  const exhausted = await g.post(a.key);
  assert.equal(exhausted.status, 429);
  assert.match(await exhausted.text(), /今日预算已用完/);
  assert.equal(g.usage().at(-1).errKind, 'budget');
  assert.deepEqual(await usage('runId=a'), await usage('keyId=' + a.id));
  const day = await usage('day=2026-11-29'), rows = g.usage();
  assert.equal(day.requests, rows.length);
  for (const field of ['input', 'output', 'cacheRead', 'cacheWrite', 'amount']) {
    assert.equal(day[field], rows.reduce((sum, r) => sum + (r[field] || 0), 0));
  }
  assert.deepEqual([day.providers.p0.requests, day.providers.p1.tokens], [1, 32]);
  now += 60000;
  assert.equal((await g.post(a.key)).status, 200);
  assert.equal((await g.post(a.key)).status, 429); // 每单累计没有随日界清零
  assert.equal((await g.post(b.key)).status, 200);
  state = g.read('gateway-state.json');
  assert.deepEqual([state.daily.day, state.daily.tokens], ['2026-11-30', 32]);
  assert.deepEqual(g.hosts.map(h => h.calls.length), [2, 3]);
});

test('两单并发、总金额和每家 token 额度独立，升级时按旧 JSONL 补齐当日计数', async t => {
  const now = Date.parse('2026-11-29T00:00:00Z');
  t.mock.method(Date, 'now', () => now);
  const g = await setup(t), a = await g.issue({ runId: 'a' }), b = await g.issue({ runId: 'b' });
  for (const [i, p] of g.config.providers.entries()) p.prices = { ['m' + i]: { input: 1 } };
  g.config.providers[0].daily = { tokens: 32 }; g.config.daily = { amount: 36 / 1e6 };
  g.save(); await g.restart();
  const ready = [], respond = g.hosts[0].respond;
  g.hosts[0].respond = res => { ready.push(res); if (ready.length === 2) ready.forEach(r => respond(r)); };
  const pair = await Promise.all([g.post(a.key), g.post(b.key)]);
  assert.ok(pair.every(r => r.status === 200));
  // 模拟第 1 批留下的文件：有 key 和日志，状态还没有 daily。
  const state = g.read('gateway-state.json'); delete state.daily;
  writeJson(g.file('gateway-state.json'), state);
  await g.restart();
  assert.deepEqual((await (await g.manage('GET')).json()).map(k => k.usedTokens), [16, 16]);
  assert.equal((await g.post(a.key)).status, 200);
  assert.equal((await g.post(b.key)).status, 429);
  assert.deepEqual(g.hosts.map(h => h.calls.length), [2, 1]);
  const usage = await (await g.raw('/_vpsc/usage', 'GET', { 'x-vpsc-token': g.admin })).json();
  assert.equal(usage.requests, 4);
  assert.equal(usage.tokens, 48);
  assert.equal(usage.amount, 36 / 1e6);
  assert.deepEqual(g.read('gateway-state.json').cooldowns, {});
});

test('吊销会终止在途请求，返回后查询可见这次最终账目；去掉上游仍可回收', async t => {
  const g = await setup(t), { key, id } = await g.issue({ runId: 'interrupt' });
  g.hosts[0].respond = res => res.write('data: {"usage":{"prompt_tokens":4}}\n\n');
  const r = await g.post(key, 'openai', { stream: true });
  assert.equal(r.status, 200);
  assert.equal((await g.manage('DELETE', id)).status, 200);
  const headers = { 'x-vpsc-token': g.admin };
  const sum = await (await g.raw('/_vpsc/usage?runId=interrupt', 'GET', headers)).json();
  assert.deepEqual([sum.requests, sum.tokens], [1, 4]);
  const second = await g.issue();
  g.config.providers = []; g.save(); await g.restart();
  assert.equal((await g.manage('DELETE', second.id)).status, 200);
  assert.equal((await g.raw('/_vpsc/usage?keyId=' + id, 'GET', headers)).status, 200);
  await g.issue();
  assert.equal((await g.status()).healthy, false);
  assert.equal((await g.post(key, 'anthropic')).status, 503);
  assert.equal((await g.raw('/_vpsc/status', 'GET', {})).status, 401);
});

test('空配置和空 key 库也能做管理，业务入口单独返回 503', async t => {
  const g = await setup(t, []), headers = { 'x-vpsc-token': g.admin };
  for (const route of ['keys', 'usage', 'status']) {
    assert.equal((await g.raw('/_vpsc/' + route, 'GET', {})).status, 401);
    assert.equal((await g.raw('/_vpsc/' + route, 'GET', headers)).status, 200);
  }
  assert.equal((await g.raw('/_vpsc/keys', 'POST', {}, {})).status, 401);
  const { key, id } = await g.issue();
  assert.equal((await g.status()).healthy, false);
  assert.equal((await g.post(key, 'anthropic')).status, 503);
  assert.equal(g.usage()[0].keyId, id);
  assert.equal((await g.raw('/unknown', 'GET', {})).status, 404);
});

test('日志已追加、日计数原子写失败，恢复只入账一次', async t => {
  const g = await setup(t);
  g.config.daily = { tokens: 16 }; g.save(); await g.restart();
  const { key } = await g.issue();
  const rename = fs.renameSync;
  let fault = true;
  t.mock.method(fs, 'renameSync', (src, dest) => {
    if (fault && dest === g.file('gateway-state.json') && fs.existsSync(g.file('gateway-usage.jsonl'))) {
      fault = false; throw Error('simulated disk error');
    }
    return rename(src, dest);
  });
  assert.equal((await g.post(key)).status, 500);
  assert.equal(g.usage().length, 1);
  assert.equal(g.usage()[0].errKind, 'other');
  await g.restart();
  assert.equal((await g.post(key)).status, 429);
  assert.equal(g.read('gateway-state.json').daily.tokens, 16);
  assert.equal((await (await g.manage('GET')).json())[0].usedTokens, 16);
  assert.deepEqual(g.usage().map(r => r.input), [12, 0]);
  assert.equal(g.hosts[0].calls.length, 1);
});

test('上传未结束就取消，吊销返回时已记最终请求数', async t => {
  const g = await setup(t), { id, key } = await g.issue({ runId: 'upload' });
  const client = await g.uploading(key);
  t.after(() => client.destroy());
  assert.equal((await g.manage('DELETE', id)).status, 200);
  const r = await g.raw('/_vpsc/usage?runId=upload', 'GET', { 'x-vpsc-token': g.admin });
  const sum = await r.json();
  assert.deepEqual([sum.requests, sum.tokens, g.hosts[0].calls.length], [1, 0, 0]);
});

test('恰好 80% 的小额费用也亮标，未到线不提前亮', () => {
  const daily = { amount: 5 / 1e6 };
  assert.equal(core.reached(daily, { amount: 4 / 1e6 }, 0.8), true);
  assert.equal(core.reached(daily, { amount: 3.999 / 1e6 }, 0.8), false);
});

// 通过服务实际登记的周期回调执行检查，不必等五分钟或一天。
function maintenance(t) {
  const callbacks = new Map(), interval = global.setInterval;
  t.mock.method(global, 'setInterval', (fn, ms, ...args) => {
    callbacks.set(ms, fn);
    return interval(fn, ms, ...args);
  });
  return { check: () => callbacks.get(300000)(), prune: () => callbacks.get(86400e3)() };
}

test('每请求只追加日志，半行截断后重启重放；清理折入 carried 后预算仍然生效', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const tasks = maintenance(t), g = await setup(t);
  g.config.providers[0].prices = { m0: { input: 1 } };
  g.save(); await g.restart();
  const { id, key } = await g.issue({ tokenBudget: 32 });
  const keysFile = g.file('gateway-keys.json'), log = g.file('gateway-usage.jsonl');
  const rename = t.mock.method(fs, 'renameSync');
  await Promise.all([g.post(key), g.post(key)]);
  assert.equal(rename.mock.calls.filter(c => c.arguments[1] === keysFile).length, 0);
  fs.appendFileSync(log, '{"t":');
  await g.restart();
  const accounts = async () => (await (await g.manage('GET')).json())[0];
  assert.equal((await accounts()).usedTokens, 32);
  assert.equal(g.usage().length, 2);
  now += 121 * 86400e3;
  tasks.prune();
  assert.equal(fs.readFileSync(log, 'utf8'), '');
  assert.deepEqual(g.read('gateway-keys.json').keys[0].carried, { tokens: 32, amount: 24 / 1e6 });
  await g.restart();
  const k = await accounts();
  assert.deepEqual([k.id, k.usedTokens, k.usedAmount], [id, 32, 24 / 1e6]);
  assert.equal((await g.post(key)).status, 429);
});

test('carried 已提交但 JSONL 替换失败，重启完成清理且不重复折入', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const tasks = maintenance(t), g = await setup(t), { key } = await g.issue();
  await g.post(key);
  now += 121 * 86400e3;
  const rename = fs.renameSync;
  const mock = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === g.file('gateway-usage.jsonl')) throw Error('simulated disk error');
    rename(from, to);
  });
  tasks.prune();
  assert.equal(g.usage().length, 1);
  assert.equal(g.read('gateway-keys.json').keys[0].carried.tokens, 16);
  mock.mock.restore();
  await g.restart();
  assert.equal(fs.readFileSync(g.file('gateway-usage.jsonl'), 'utf8'), '');
  await g.post(key); await g.restart();
  assert.equal((await (await g.manage('GET')).json())[0].usedTokens, 32);
});

test('吊销或过期满七天后才清 key，日清理和启动均保留近期开销', async t => {
  const day = 86400e3;
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const tasks = maintenance(t), g = await setup(t);
  const a = await g.issue(), b = await g.issue({ expiresAt: now + day });
  await g.post(a.key); await g.post(b.key);
  await g.manage('DELETE', a.id);
  const ids = async () => (await (await g.manage('GET')).json()).map(k => k.id);
  now += 7 * day;
  await g.manage('DELETE', a.id);
  tasks.prune();
  assert.deepEqual(await ids(), [a.id, b.id]);
  now++;
  tasks.prune();
  assert.deepEqual(await ids(), [b.id]);
  now += day;
  await g.restart();
  assert.deepEqual(await ids(), []);
  assert.deepEqual(g.usage().map(r => r.keyId), [a.id, b.id]);
});

test('四家探测 401 时报警，成功清鉴权，混合健康时 flow-beat 仍报需处理的供应商', async t => {
  const tasks = maintenance(t), g = await setup(t, ['openai', 'anthropic', 'openai', 'anthropic']);
  g.config.providers[0].baseURL = g.config.providers[0].baseURL.replace('/v1', '/custom');
  g.config.providers[1].baseURL = g.config.providers[1].baseURL.replace('/v1', '');
  g.save();
  for (const h of g.hosts) h.probeStatus = 401;
  await tasks.check();
  const alarm = () => beats({ CONF_DIR: g.dir }).judge().find(w => w.id === 'gateway');
  let status = await g.status();
  assert.equal(status.healthy, false);
  assert.deepEqual(status.needsAttention, ['p0', 'p1', 'p2', 'p3']);
  assert.ok(g.hosts.every(h => h.probeAuthorized && h.probeCalls === 2 && !h.calls.length));
  assert.deepEqual(g.hosts.map(h => h.probePath), ['/custom/models', '/v1/models', '/v1/models', '/v1/models']);
  for (const id of status.needsAttention) assert.ok(alarm().why.includes(id));
  g.hosts[0].probeStatus = 200;
  g.hosts[1].probeStatus = 405;
  await tasks.check();
  status = await g.status();
  assert.ok(status.healthy && status.providers.p0.lastSuccessAt);
  assert.equal(status.providers.p0.cooldown, null);
  assert.deepEqual(status.needsAttention, ['p1', 'p2', 'p3']);
  assert.match(alarm().why, /p1 鉴权失败/);
  for (const h of g.hosts) {
    assert.ok(!JSON.stringify(status).includes(h.secret) && !alarm().why.includes(h.secret));
    h.probeStatus = 200;
  }
  await tasks.check();
  assert.equal(alarm(), undefined);
});

test('探测成功只清鉴权、余额冷却保留，换 key 自动解冷，管理清一家或全清均鉴权', async t => {
  const tasks = maintenance(t), g = await setup(t), { key } = await g.issue();
  const cool = (body, auth = true) => g.raw('/_vpsc/cool', 'POST', auth ? { 'x-vpsc-token': g.admin } : {}, body);
  const [a, b] = g.hosts;
  a.respond = res => json(res, {}, 429);
  await g.post(key);
  a.probeStatus = 402; b.probeStatus = 403;
  await tasks.check();
  a.probeStatus = 200;
  await tasks.check();
  let status = await g.status();
  // 列模型成功证明不了有钱：余额冷却（30 分钟）留着，仍是最晚到期的那类
  assert.equal(status.providers.p0.cooldown.type, 'balance');
  assert.ok(status.providers.p0.cooldown.deadlines.balance > Date.now());
  assert.ok(status.providers.p0.cooldown.deadlines.rate);
  a.probeStatus = 401;
  await tasks.check();
  b.probeStatus = 404; b.secret = randomUUID();
  writeText(g.file('p1.key'), b.secret);
  await tasks.check();
  status = await g.status();
  assert.ok(b.probeAuthorized && status.providers.p1.available);
  assert.equal(status.providers.p1.cooldown, null);
  b.probeStatus = 403;
  await tasks.check();
  for (const body of [{ provider: 'p0' }, { all: true }]) assert.equal((await cool(body, false)).status, 401);
  for (const body of [{ provider: 'missing' }, { all: false }, { all: true, provider: 'p1' }]) assert.equal((await cool(body)).status, 400);
  assert.deepEqual((await g.status()).needsAttention, ['p0', 'p1']);
  assert.equal((await cool({ provider: 'p0' })).status, 200);
  assert.deepEqual((await g.status()).needsAttention, ['p1']);
  assert.equal((await cool({ all: true })).status, 200);
  assert.deepEqual(g.read('gateway-state.json').cooldowns, {});
  assert.deepEqual((await g.status()).needsAttention, []);
});

test('探测回 400 / 500 / 429 不冷却好上游（只认 401 / 402 / 403）', async t => {
  const tasks = maintenance(t), g = await setup(t);
  for (const s of [400, 500, 429]) {
    g.hosts[0].probeStatus = s;
    await tasks.check();
    const p0 = (await g.status()).providers.p0;
    assert.equal(p0.cooldown, null);
    assert.ok(p0.available);
  }
});

const hourMs = 3600000, weekMs = 168 * hourMs;
const friday = Date.parse('2026-12-04T13:59:00+08:00');
const peak = { days: [1, 2, 3, 4, 5], hours: [[14, 18]], mult: 2, avoid: true };
function plan(extra) {
  return { unit: '积分', window5h: 2000, weekly: 10000, offPeakMult: 0.5,
    rate: { m0: { input: 4.6, cacheRead: 1.1, output: 16 } }, ...extra };
}
function quota(g) {
  const auth = { 'x-vpsc-token': g.admin };
  return {
    async get() { const r = await g.raw('/_vpsc/plan', 'GET', auth); assert.equal(r.status, 200); return (await r.json()).p0; },
    set: body => g.raw('/_vpsc/plan/p0/calibrate', 'POST', auth, body)
  };
}
for (const kind of ['openai', 'anthropic']) test('3a 积分拆缓存、跨高峰按发出时刻结算 ' + kind, async t => {
  let now = friday;
  const g = await setup(t, [kind], { now: () => now });
  g.config.providers[0].plan = plan(); g.config.providers[0].prices = { m0: { input: 1 } };
  g.config.peaks = { p0: peak }; g.save(); await g.restart();
  const { key } = await g.issue();
  const usage = kind === 'openai' ? { prompt_tokens: 12000, prompt_tokens_details: { cached_tokens: 2000 }, completion_tokens: 1000 }
    : { input_tokens: 9000, cache_creation_input_tokens: 1000, cache_read_input_tokens: 2000, output_tokens: 1000 };
  g.hosts[0].respond = res => { now += 60000; json(res, { usage }); };
  for (const points of [3.21, 6.42]) {
    assert.equal((await g.post(key, kind)).status, 200);
    assert.ok(Math.abs(g.usage().at(-1).points - points) < 1e-10);
  }
  const base = (kind === 'openai' ? 10000 : 9000) / 1e6;
  assert.deepEqual(g.usage().map(r => r.amount), [base, 2 * base]);
  assert.deepEqual(g.usage().map(r => r.peak), [false, true]);
});

test('3a 五小时窗口从首发起算，到点结束，校准、周重置及重启', async t => {
  let now = friday;
  const g = await setup(t, undefined, { now: () => now }), q = quota(g);
  g.config.providers[0].plan = plan({ window5h: 2, weekly: 4 }); g.save(); await g.restart();
  const { key } = await g.issue({ runId: 'a' });
  // 独立会话测恢复时间；已成功换家的会话会保持亲和。
  const post = () => g.post(key, 'openai', {}, { 'x-vpsc-session': randomUUID() });
  assert.equal((await g.raw('/_vpsc/plan', 'GET', {})).status, 401);
  assert.equal((await g.raw('/_vpsc/plan/p0/calibrate', 'POST', {}, { used5h: 1 })).status, 401);
  assert.equal((await q.get()).window5hResetAt, null);
  await post();
  const initial = await q.get();
  assert.equal(initial.window5hResetAt, now + 5 * hourMs);
  assert.equal(initial.weekResetAt, now + weekMs);
  await g.restart(); assert.deepEqual(await q.get(), initial);
  const reset = now + hourMs;
  assert.equal((await q.set({ used5h: 2, window5hResetAt: reset, usedWeek: 1, weekResetAt: '2026-12-12 20:20' })).status, 200);
  assert.equal((await q.set({ used5h: 9, weekResetAt: 'bad' })).status, 400);
  const calibrated = await q.get(); await g.restart();
  assert.deepEqual(await q.get(), calibrated);
  assert.deepEqual([calibrated.used5h, calibrated.usedWeek, calibrated.window5h, calibrated.weekly, calibrated.calibratedAt],
    [2, 1, 2, 4, now]);
  await post(); assert.equal(g.usage().at(-1).provider, 'p1');
  now = reset; assert.equal((await q.get()).window5hResetAt, null); now += 1234;
  await post(); assert.equal((await q.get()).window5hResetAt, now + 5 * hourMs);
  await q.set({ usedWeek: 4 }); await post(); assert.equal(g.usage().at(-1).provider, 'p1');
  now = Date.parse('2026-12-12T20:20:00+08:00') + weekMs;
  assert.deepEqual([(await q.get()).usedWeek, (await q.get()).weekResetAt], [0, now + weekMs]);
  await post(); assert.equal(g.usage().at(-1).provider, 'p0');
  assert.deepEqual(g.read('gateway-state.json').cooldowns, {});
});

test('3a 同时两单各自扣分、同 runId 换 key 后仍限额', async t => {
  const g = await setup(t, undefined, { now: () => friday });
  g.config.providers[0].plan = plan({ perJob: 1, offPeakMult: 1 }); g.save(); await g.restart();
  g.hosts[0].respond = res => json(res, { usage: { output_tokens: 625 } });
  const [a, b, again] = await Promise.all(['a', 'b', 'a'].map(runId => g.issue({ runId })));
  await Promise.all([g.post(a.key), g.post(b.key)]);
  assert.deepEqual(g.hosts.map(h => h.calls.length), [2, 0]);
  await g.restart(); await g.post(again.key);
  assert.equal(g.usage().at(-1).provider, 'p1');
  const denied = await g.post(b.key, 'openai', { model: 'p0/m0' });
  assert.equal(denied.status, 429); assert.match(await denied.text(), /本单额度已用完/);
  assert.equal(g.usage().at(-1).errKind, 'budget');
  assert.equal((await quota(g).get()).usedWeek, 2);
});

test('3a 工作日高峰避开新会话、亲和换家后留在新家、周六恢复', async t => {
  let now = friday;
  const g = await setup(t, undefined, { now: () => now });
  g.config.peaks = { p0: peak }; g.save(); await g.restart();
  const { key } = await g.issue({ runId: 'job' });
  g.hosts[0].respond = res => json(res, { usage: { prompt_tokens: 2000, prompt_tokens_details: { cached_tokens: 2000 } } });
  const post = session => g.post(key, 'openai', {}, { 'x-vpsc-session': session });
  await post('a'); now += 60000; await post('a'); await post('b');
  assert.deepEqual(g.usage().map(r => r.provider), ['p0', 'p0', 'p1']);
  now += 24 * hourMs; await post('c');
  g.hosts[0].respond = res => json(res, {}, 503);
  await post('c'); now += 60000; await post('c');
  assert.deepEqual(g.usage().slice(-3).map(r => r.provider), ['p0', 'p1', 'p1']);
  const sum = await (await g.raw('/_vpsc/usage?runId=job','GET', { 'x-vpsc-token': g.admin })).json();
  assert.equal(sum.switches, 2);
});

test('3a Retry-After 短等一次、长等或再次 429 即换家；换家日志只含元数据', async t => {
  let now = friday, hold = 10, left = 1;
  const waits = [], logs = [];
  t.mock.method(console, 'info', (...args) => logs.push(args.join(' ')));
  const g = await setup(t, undefined, { now: () => now, sleep: async ms => { waits.push(ms); now += ms; } });
  g.config.rateWaitMax = 20; g.save(); await g.restart();
  const { key } = await g.issue({ runId: 'job-42' });
  g.hosts[0].respond = res => {
    if (left-- > 0) { res.setHeader('retry-after', String(hold)); json(res, { error: g.prompt }, 429); }
    else json(res, {});
  };
  await g.post(key); assert.deepEqual(g.hosts.map(h => h.calls.length), [2, 0]);
  hold = 60; left = 1; await g.post(key); now += 61000;
  hold = 10; left = 2; await g.post(key, 'openai', {}, { 'x-vpsc-session': 'next' });
  assert.deepEqual(waits, [10000, 10000]); assert.deepEqual(g.hosts.map(h => h.calls.length), [5, 2]);
  assert.equal(logs.filter(s => ['job-42','p0','p1','rate'].every(v => s.includes(v))).length, 2);
  const artifacts = logs.join('') + JSON.stringify(g.usage()) + JSON.stringify(await g.status()) +
    await (await g.raw('/_vpsc/plan', 'GET', { 'x-vpsc-token': g.admin })).text();
  for (const secret of [g.prompt, g.reply, key, g.admin, ...g.hosts.map(h => h.secret)]) assert.ok(!artifacts.includes(secret));
});

test('3a 套餐429或额度错误按窗口冷却，不被全冷却探测穿透', async t => {
  let now = friday;
  const g = await setup(t, undefined, { now: () => now });
  g.config.providers[0].plan = plan(); g.save(); await g.restart();
  const { key } = await g.issue();
  g.hosts[0].respond = res => json(res, { error: { message: 'quota exhausted' } }, 429);
  await g.post(key); assert.equal((await g.status()).providers.p0.cooldown.until, now + 5 * hourMs);
  await g.post(key, 'openai', { model: 'p0/m0' }); assert.equal(g.hosts[0].calls.length, 1);
  now += 5 * hourMs;
  g.hosts[0].respond = res => json(res, { error: { reset_at: new Date(now + 123456).toISOString() } }, 402);
  await g.post(key); assert.equal((await g.status()).providers.p0.cooldown.until, now + 123456);
});

test('3a maxJobs 按 runId 占位、等待吊销释放、满时 429 和 Retry-After，短单不去长家', async t => {
  let now = friday, release;
  const waits = [];
  const g = await setup(t, ['openai','openai','openai'], { now: () => now, sleep: async ms => {
    waits.push(ms); now += ms; if (release) { const fn = release; release = null; await fn(); }
  } });
  const [p, fallback, kimi] = g.config.providers;
  p.maxJobs = 2; fallback.maxJobs = 1; kimi.longOnly = true; g.config.slotWaitMax = 3;
  g.save(); await g.restart();
  const [a, b, c, d, same] = await Promise.all(['a','b','c','d','a'].map(runId => g.issue({ runId })));
  await Promise.all([g.post(a.key), g.post(same.key), g.post(b.key)]);
  await g.restart(); await g.post(c.key);
  assert.deepEqual(g.hosts.map(h => h.calls.length), [3,1,0]);
  const denied = await g.post(d.key); assert.equal(denied.status, 429); assert.ok(Number(denied.headers.get('retry-after')) > 0);
  assert.equal(waits.reduce((a,b) => a+b, 0), 3000);
  release = () => g.manage('DELETE', b.id); assert.equal((await g.post(d.key)).status, 200);
  now += 120000; assert.equal((await g.post(c.key, 'openai', {}, { 'x-vpsc-session': 'fresh' })).status, 200);
  assert.deepEqual(g.hosts.map(h => h.calls.length), [5,1,0]);
});

test('3a longOnly 兼顾签发分类和单次请求体估算', async t => {
  const g = await setup(t, undefined, { now: () => friday });
  g.config.providers[0].longOnly = true; g.config.longTokens = 200; g.save(); await g.restart();
  const a = await g.issue(), b = await g.issue({ long: true });
  await g.post(a.key); await g.post(b.key); await g.post(a.key, 'openai', { messages: [{role:'user',content:'x'.repeat(2000)}] });
  await g.post(a.key);
  assert.deepEqual(g.usage().map(r => r.provider), ['p1','p0','p0','p1']);
});

test('3a 出口保留客户端标识与协商头，移除私有认证、Cookie 和会话头', async t => {
  const g = await setup(t), { key } = await g.issue();
  const headers = { 'user-agent': 'OpenCode/test', accept: 'application/json', cookie: g.admin, 'x-vpsc-session': g.prompt, 'x-vpsc-token': g.admin };
  await g.post(key, 'openai', {}, headers);
  const sent = g.hosts[0].calls[0].headers;
  assert.deepEqual([sent['user-agent'], sent.accept], ['OpenCode/test','application/json']);
  assert.ok(!sent.cookie && !sent['x-vpsc-session'] && !sent['x-vpsc-token']);
});

test('3a 示例配置可解析，按组共用套餐额度及长单兜底', () => {
  const cfg = core.parseConfig(JSON.parse(fs.readFileSync(path.join(__dirname, '../../docs/gateway-example-3.json'))));
  assert.equal(cfg.providers.length, 3);
  const p = cfg.providers.find(p => p.plan);
  assert.equal(p.maxJobs, 2); assert.equal(Object.keys(p.plan.rate).length, 3);
  assert.equal(cfg.groups.mid[0], cfg.groups.heavy[0]);
  assert.equal(cfg.providers.find(p => p.longOnly).maxJobs, 1);
});

test('3a 上游 400 和 SSE 错误中的隐私报文不回显', async t => {
  const g = await setup(t), { key } = await g.issue();
  const sample = [g.prompt, g.hosts[0].secret, randomUUID() + '@example.invalid'].join(' ');
  g.hosts[0].respond = res => json(res, { error: { message: sample } }, 400);
  const bad = await g.post(key);
  assert.equal(bad.status, 400); assert.ok(!(await bad.text()).includes(sample));
  g.hosts[0].respond = res => res.end('data: ' + JSON.stringify({ error: { message: sample } }) + '\n\n');
  const stream = await g.post(key, 'openai', { stream: true });
  const body = await stream.text(); assert.match(body, /error/); assert.ok(!body.includes(sample));
});

test('3a 明细已提交但状态写失败，重启补记积分一次', async t => {
  const g = await setup(t, undefined, { now: () => friday });
  g.config.providers[0].plan = plan(); g.save(); await g.restart();
  const { key } = await g.issue({ runId: 'r' });
  const rename = fs.renameSync;
  let fail = true;
  t.mock.method(fs, 'renameSync', (from,to) => {
    if (fail && to === g.file('gateway-state.json') && fs.existsSync(g.file('gateway-usage.jsonl'))) {
      fail = false; throw Error();
    }
    return rename(from,to);
  });
  assert.equal((await g.post(key)).status, 500);
  await g.restart(); await g.restart();
  assert.ok(g.usage()[0].points > 0);
  assert.equal((await quota(g).get()).used5h, g.usage()[0].points);
});

test('3a 等空位时不能提前使用仍在冷却的供应商', async t => {
  let now = friday;
  const g = await setup(t, undefined, { now: () => now, sleep: async ms => { now += ms; } });
  g.config.providers[0].maxJobs = 1; g.config.slotWaitMax = 1; g.save(); await g.restart();
  const a = await g.issue({ runId: 'a' }), b = await g.issue({ runId: 'b' });
  await g.post(a.key);
  g.hosts[1].respond = res => json(res, {}, 503);
  await g.post(a.key, 'openai', { model: 'p1/m1' });
  assert.equal((await g.post(b.key)).status, 429);
  assert.equal(g.hosts[1].calls.length, 1);
});

test('3a 回包跨窗口只记所属窗口，每单仍计入迟到的积分', async t => {
  let now = friday;
  const g = await setup(t, undefined, { now: () => now });
  g.config.providers[0].plan = plan({ perJob: 1, offPeakMult: 1 }); g.save(); await g.restart();
  const a = await g.issue({ runId: 'slow' }), b = await g.issue({ runId: 'new' });
  let finish;
  const arrived = new Promise(resolve => { g.hosts[0].respond = res => { finish = res; resolve(); }; });
  const pending = g.post(a.key); await arrived;
  assert.equal((await quota(g).get()).window5hStartAt, now);
  now += 5 * hourMs;
  g.hosts[0].respond = res => json(res, { usage: { completion_tokens: 625 } });
  await g.post(b.key); json(finish, { usage: { completion_tokens: 625 } }); await pending;
  const current = await quota(g).get();
  assert.deepEqual([current.used5h, current.usedWeek], [1, 2]);
  assert.equal((await g.post(a.key, 'openai', { model: 'p0/m0' })).status, 429);
});

test('3a 429 实际尝试的两家都进入每单用量，缺省 perJob 为 800', async t => {
  const g = await setup(t, undefined, { now: () => friday });
  g.config.providers[0].plan = plan({ offPeakMult: 1 }); g.save(); await g.restart();
  const { key } = await g.issue({ runId: 'r' });
  g.hosts[0].respond = res => json(res, { usage: { completion_tokens: 500000 } });
  await g.post(key); await g.post(key);
  const second = await g.issue({ runId: 's' });
  g.hosts[0].respond = res => json(res, {}, 429);
  await g.post(second.key);
  const query = id => g.raw('/_vpsc/usage?runId=' + id, 'GET', { 'x-vpsc-token': g.admin });
  const r = await (await query('r')).json(), s = await (await query('s')).json();
  assert.deepEqual([r.providers.p0.points, r.providers.p1.requests, r.switches], [800, 1, 1]);
  assert.deepEqual([s.requests, s.providers.p0?.requests, s.providers.p1?.requests, s.switches], [1, 1, 1, 1]);
});

test('3a 部分校准保留未填的窗口，错误参数不能部分生效', () => {
  const plans = require('../gateway-plan.js'), state = {};
  plans.calibrate(state, 'glm', { usedWeek: 40, weekResetAt: friday + weekMs }, friday);
  assert.equal(state.plans.glm.window5hResetAt, null);
  assert.throws(() => plans.calibrate(state, 'glm', { usedWeek: 99, used5h: -1 }, friday));
  assert.equal(state.plans.glm.usedWeek, 40);
  assert.throws(() => plans.parsePlan(plan({ rate: {} }), ['m0']));
  assert.throws(() => plans.parsePeak({ ...peak, days: [0, 1] }));
});

test('3a 无可用凭证时仍可查套餐、校准结果在重新加载后可用', async t => {
  const g = await setup(t, undefined, { now: () => friday }), q = quota(g);
  g.config.providers[0].plan = plan(); g.config.providers[0].keyFile = 'pending.key'; g.save(); await g.restart();
  assert.equal((await q.set({ usedWeek: 120 })).status, 200);
  g.config.providers[0].keyFile = 'p0.key'; g.save(); await g.restart();
  assert.equal((await q.get()).usedWeek, 120);
});

test('3a 无凭证套餐标明「无可用凭证」、能校准，但不参与选路转发；凭证恢复后标记消失', async t => {
  const g = await setup(t, undefined, { now: () => friday }), q = quota(g);
  g.config.providers[0].plan = plan(); g.config.providers[0].keyFile = 'pending.key'; g.save(); await g.restart();
  const listed = await q.get();
  assert.equal(listed.noCredential, true);
  assert.match(listed.note, /无可用凭证/);
  const calibrated = await q.set({ usedWeek: 30 });
  assert.equal(calibrated.status, 200);
  assert.equal((await calibrated.json()).noCredential, true);
  // 请求只走有凭证的 p1，不会选中无凭证的 p0
  const { key } = await g.issue({ runId: 'no-cred' });
  for (let i = 0; i < 3; i++) assert.equal((await g.post(key, 'openai', { stream: false })).status, 200);
  assert.equal(g.hosts[0].calls.length, 0);
  assert.equal(g.hosts[1].calls.length, 3);
  // 反例：凭证就绪后套餐不再带标记，校准值保留
  g.config.providers[0].keyFile = 'p0.key'; g.save(); await g.restart();
  const restored = await q.get();
  assert.equal(restored.noCredential, undefined);
  assert.equal(restored.usedWeek, 30);
});

test('3a 高峰选了备用后，低谷的下一轮保持亲和', async t => {
  let now = friday + 60000;
  const g = await setup(t, undefined, { now: () => now });
  g.config.peaks = { p0: { ...peak, hours: [[14,15]] } }; g.save(); await g.restart();
  const { key } = await g.issue();
  now += 59 * 60000; await g.post(key); now += 60000; await g.post(key);
  assert.deepEqual(g.hosts.map(h => h.calls.length), [0,2]);
});

test('3a 套餐错误事件和正文中的北京重置时刻只用于冷却', async t => {
  const g = await setup(t, undefined, { now: () => friday });
  g.config.providers[0].plan = plan(); g.save(); await g.restart();
  const { key } = await g.issue();
  g.hosts[0].respond = res => res.end('data: ' + JSON.stringify({ error: { message:
    g.prompt + ' 额度已用完，重置时间 2026-12-04 15:20' } }) + '\n\n');
  const wire = await (await g.post(key, 'openai', { stream: true })).text();
  assert.ok(!wire.includes(g.prompt));
  const cooldown = (await g.status()).providers.p0.cooldown;
  assert.deepEqual([cooldown.type, cooldown.until], ['plan5h', Date.parse('2026-12-04T15:20:00+08:00')]);
});

test('3a 积分自然到线后全单共用窗口，5 小时恢复，周满到七天再恢复', async t => {
  let now = friday;
  const g = await setup(t, undefined, { now: () => now });
  g.config.providers[0].plan = plan({ offPeakMult: 1, window5h: 1, weekly: 2 }); g.save(); await g.restart();
  const a = await g.issue({ runId: 'r1' }), b = await g.issue({ runId: 'r2' });
  g.hosts[0].respond = res => json(res, { usage: { completion_tokens: 625 } });
  const post = k => g.post(k.key, 'openai', { model: 'p0/m0' });
  assert.equal((await post(a)).status, 200);
  assert.equal((await post(b)).status, 429);
  now += 5 * hourMs; assert.equal((await post(b)).status, 200);
  now += 5 * hourMs; assert.equal((await post(a)).status, 429);
  now = friday + weekMs; assert.equal((await post(a)).status, 200);
  assert.deepEqual(g.read('gateway-state.json').cooldowns, {});
});

test('3a 校准的重置时间同时纠正估算冷却，写盘失败保持前一次校准', async t => {
  let now = friday;
  const g = await setup(t, undefined, { now: () => now }), q = quota(g);
  g.config.providers[0].plan = plan(); g.save(); await g.restart();
  const a = await g.issue();
  g.hosts[0].respond = res => json(res, {}, 429);
  await g.post(a.key);
  const reset = now + hourMs;
  assert.equal((await q.set({ used5h: 2000, window5hResetAt: reset })).status, 200);
  assert.equal((await g.status()).providers.p0.cooldown.until, reset);
  now = reset; g.hosts[0].respond = res => json(res, {});
  assert.equal((await g.post(a.key, 'openai', { model: 'p0/m0' })).status, 200);
  const rename = fs.renameSync;
  const mock = t.mock.method(fs, 'renameSync', (a,b) => {
    if (b === g.file('gateway-state.json')) throw Error();
    return rename(a,b);
  });
  assert.equal((await q.set({ usedWeek: 9999 })).status, 500);
  mock.mock.restore(); assert.equal((await q.get()).usedWeek, 0);
});

test('两个节点按同账号合账、断线补报、校准和窗口到期', async t => {
  const { coordinator } = require('../gateway-sync.js');
  let now = friday;
  const g = await setup(t, ['openai'], { now: () => now });
  const cfg = g.config.providers[0];
  cfg.plan = plan({ account: 'shared', offPeakMult: 1, window5h: 2, rate: { m0: { input: 0, output: 2500, cacheRead: 0 } } });
  g.save(); await g.restart();
  const key = (await g.issue()).key;
  const admin = { 'x-vpsc-token': g.admin };
  const center = coordinator(g.dir, () => now);
  const sync = async () => {
    const r = await g.raw('/_vpsc/sync', 'GET', admin);
    assert.equal(r.status, 200);
    const report = await r.json();
    assert.ok(![key, g.admin, g.hosts[0].secret, 'shared'].some(v => JSON.stringify(report).includes(v)));
    const reply = center.exchange('vps', report, true);
    const ack = await g.raw('/_vpsc/sync', 'POST', admin, reply);
    assert.equal(ack.status, 200);
    return report;
  };
  assert.equal((await g.post(key)).status, 200);
  const report = await sync();
  const peer = JSON.parse(JSON.stringify(report));
  now += 500;
  for (const stream of peer) for (const e of stream.events) e.at += 500;
  center.exchange('worker', peer);
  center.exchange('worker', peer);
  await sync();
  assert.equal((await quota(g).get()).used5h, 2);
  assert.equal((await quota(g).get()).window5hStartAt, friday);
  assert.equal((await g.post(key)).status, 429);
  now += 100000;
  assert.equal((await g.post(key)).status, 200, '断线只按本机用量');
  await sync();
  assert.equal((await quota(g).get()).used5h, 3);
  assert.equal((await quota(g).set({ used5h: 0.25 })).status, 200);
  await sync(); assert.equal((await quota(g).get()).used5h, 0.25);
  now = friday + 5 * hourMs;
  await sync(); assert.equal((await g.post(key)).status, 200);
});

test('两台独立网关在同一窗口及周额度上同时停、同时恢复，重启不重报', async t => {
  let now = friday;
  const nodes = [];
  for (const name of ['vps', 'worker']) {
    const g = await setup(t, ['openai'], { now: () => now });
    g.config.providers[0].plan = plan({ account: 'same', weekly: 3, window5h: 2, offPeakMult: 1,
      rate: { m0: { input: 0, cacheRead: 0, output: 2500 } } });
    g.save(); await g.restart();
    const key = (await g.issue()).key;
    nodes.push({ g, name, key, auth: { 'x-vpsc-token': g.admin } });
  }
  const center = require('../gateway-sync.js').coordinator(nodes[0].g.dir, () => now);
  async function beat({ g, name, auth }) {
    const report = await (await g.raw('/_vpsc/sync', 'GET', auth)).json();
    const state = center.exchange(name, report, name === 'vps');
    assert.equal((await g.raw('/_vpsc/sync', 'POST', auth, state)).status, 200);
  }
  const [a,b] = nodes;
  for (const n of nodes) { assert.equal((await n.g.post(n.key)).status, 200); now += 1000; }
  await beat(b); await beat(a); await beat(b);
  await b.g.restart();
  for (const n of nodes) {
    assert.equal((await quota(n.g).get()).window5hStartAt, friday);
    assert.equal((await n.g.post(n.key)).status, 429);
  }
  now = friday + 5 * hourMs;
  for (const n of nodes) { await beat(n); assert.equal((await quota(n.g).get()).used5h, 0); }
  assert.equal((await b.g.post(b.key)).status, 200);
  await beat(b); await beat(a);
  for (const n of nodes) assert.equal((await n.g.post(n.key)).status, 429);
  assert.equal((await quota(a.g).set({ usedWeek: 0, weekResetAt: now + 1000 })).status, 200);
  await beat(a); await beat(b);
  assert.equal((await quota(b.g).get()).usedWeek, 0);
  now += 1001;
  for (const n of nodes) { await beat(n); assert.equal((await quota(n.g).get()).usedWeek, 0); }
});

test('共享账号初次启用继承 3a 窗口、实际用量和校准', async t => {
  let now = friday;
  const g = await setup(t, ['openai'], { now: () => now });
  g.config.providers[0].plan = plan(); g.save(); await g.restart();
  const key = (await g.issue()).key;
  await g.post(key);
  await quota(g).set({ used5h: 123, usedWeek: 345 });
  now += 1000;
  g.config.providers[0].plan.account = 'newly-shared'; g.save(); await g.restart();
  const auth = { 'x-vpsc-token': g.admin };
  const center = require('../gateway-sync.js').coordinator(g.dir, () => now);
  const r = await (await g.raw('/_vpsc/sync', 'GET', auth)).json();
  await g.raw('/_vpsc/sync', 'POST', auth, center.exchange('vps', r, true));
  const q = await quota(g).get();
  assert.deepEqual([q.used5h, q.usedWeek, q.window5hStartAt, q.calibratedAt], [123,345,friday,friday]);
});

test('子进程实际监听遇占用只重试回环随机口，路由通告只含可用 OpenAI 上游', async t => {
  const g = await setup(t, ['openai', 'anthropic']);
  fs.unlinkSync(g.file('p0.key'));
  const ports = [], ready = [];
  const listen = http.Server.prototype.listen;
  // 端口冲突在 bind 时注入，不预探测一个可能马上再次被占的端口。
  http.Server.prototype.listen = function(port, host, cb) {
    ports.push([port, host]);
    if (port === 7695) {
      process.nextTick(() => this.emit('error', Object.assign(Error(), { code: 'EADDRINUSE' })));
      return this;
    }
    return listen.call(this, port, host, cb);
  };
  let child;
  try {
    child = await startGateway({ dir: g.dir, port: 7695, avoidOccupied: true, onRoutes: m => ready.push(m) });
    assert.deepEqual(ports.slice(-2), [[7695, '127.0.0.1'], [0, '127.0.0.1']]);
    assert.deepEqual(ready, [{ port: child.address().port, gateway: {}, error: false }]);
  } finally { http.Server.prototype.listen = listen; if (child) await close(child); }
});

test('网关按控制面名额接新 run，已有会话继续，本机 maxJobs 仍生效', async t => {
  let now = friday;
  const g = await setup(t, ['openai'], { now: () => now });
  Object.assign(g.config.providers[0], { plan: plan({ account: 'shared' }), maxJobs: 1, maxJobsTotal: 2 });
  g.config.slotWaitMax = 0; g.save(); await g.restart();
  const auth = { 'x-vpsc-token': g.admin };
  const center = require('../gateway-sync.js').coordinator(g.dir, () => now);
  async function limits(slots) {
    const r = await (await g.raw('/_vpsc/sync','GET',auth)).json();
    const reply = center.exchange('vps', r, true);
    reply.accounts[0].slots = slots;
    assert.equal((await g.raw('/_vpsc/sync','POST',auth,reply)).status, 200);
    return r[0].active;
  }
  const a = (await g.issue({ runId: 'a' })).key, b = (await g.issue({ runId: 'b' })).key;
  assert.equal(await limits(0), 0); assert.equal((await g.post(a)).status, 429);
  await limits(2); assert.equal((await g.post(a)).status, 200); assert.equal((await g.post(b)).status, 429);
  assert.equal(await limits(0), 1); assert.equal((await g.post(a)).status, 200);
});

test('回环从独立控制面接入共享控制面，已确认的近期积分也能补齐', async t => {
  const g = await setup(t, ['openai'], { now: () => friday });
  g.config.providers[0].plan = plan({ account: 'shared' }); g.save(); await g.restart();
  const auth = { 'x-vpsc-token': g.admin };
  await g.post((await g.issue()).key);
  const expected = (await quota(g).get()).used5h;
  const mod = require('../gateway-sync.js');
  const central = path.join(g.dir, 'central'); fs.mkdirSync(central);
  writeJson(path.join(central, 'gateway.json'), g.config);
  for (const dir of [g.dir, central, central]) {
    const report = await (await g.raw('/_vpsc/sync', 'GET', auth)).json();
    const reply = mod.coordinator(dir, () => friday).exchange('local', report);
    assert.equal((await g.raw('/_vpsc/sync','POST',auth,reply)).status, 200);
  }
  const [source] = await (await g.raw('/_vpsc/sync', 'GET', auth)).json();
  const { accounts } = mod.coordinator(central, () => friday).exchange('worker',
    [{ account: source.account, epoch: randomUUID(), events: [] }]);
  assert.equal(accounts[0].other.used5h, expected);
  assert.equal((await quota(g).get()).used5h, expected);
});

test('C8 首字节、最终错误分类、换家及隐私经网关入口验证', async t => {
  let now = Date.UTC(2026, 11, 7);
  const g = await setup(t, undefined, { memoryOnly: true, now: () => now, sleep: async ms => { now += ms; } });
  const logs = [], errors = [];
  for (const method of ['info','error','warn']) t.mock.method(console, method, (...args) => logs.push(args.join(' ')));
  const account = randomUUID();
  g.config.providers[0].plan = { ...plan(), account };
  g.config.peaks = { p0: { days: [1], hours: [[0,24]], mult: 2 } }; g.save(); await g.restart();
  const { key, id } = await g.issue({ runId: 'trace' });
  const headers = { 'x-vpsc-token': g.admin };
  const get = async () => (await g.raw('/_vpsc/trace?runId=trace', 'GET', headers)).json();
  const last = async () => (await get()).rows.at(-1);
  const cool = async () => assert.equal((await g.raw('/_vpsc/cool', 'POST', headers, { all: true })).status, 200);
  const [p,q] = g.hosts;
  for (const stream of [false,true]) {
    p.respond = res => { now += 17; res.end(stream ? 'data: {}\n\ndata: [DONE]\n\n' : JSON.stringify({ content: g.reply })); };
    assert.equal((await g.post(key, 'openai', { stream, model: 'p0/m0' })).status, 200);
    const r = await last();
    assert.equal(r.ttfbMs, 17); assert.ok(r.ttfbMs <= r.elapsedMs);
    assert.equal(r.errKind, null); assert.equal(r.peak, true);
  }
  for (const [status,kind] of [[429,'rate'],[500,'upstream'],[401,'auth'],[403,'auth'],[400,'client']]) {
    await cool();
    p.respond = res => { now += 3; json(res, { error: g.prompt }, status); };
    errors.push(await (await g.post(key, 'openai', { model: 'p0/m0' })).text());
    assert.equal((await last()).errKind, kind);
  }
  await cool();
  p.respond = res => json(res, {}, 500);
  q.respond = res => json(res, { content: g.reply });
  assert.equal((await g.post(key)).status, 200);
  const switched = await last();
  assert.deepEqual([switched.attempts, switched.switches, switched.errKind, switched.provider], [2,1,null,'p1']);
  assert.equal('peak' in switched, false);
  const budget = await g.issue({ runId: 'trace', tokenBudget: 0 });
  errors.push(await (await g.post(budget.key)).text());
  assert.deepEqual([(await last()).errKind, (await last()).ttfbMs], ['budget',null]);
  errors.push(await (await g.post(key, 'openai', { model: g.prompt })).text());
  assert.equal((await last()).errKind, 'other');
  const disconnected = await g.uploading(key);
  // 等 JSONL 的提交点，避免用定时等待猜测断开事件的处理次序。
  const append = fs.appendFileSync;
  const recorded = new Promise(resolve => t.mock.method(fs, 'appendFileSync', (...args) => {
    const value = append(...args);
    if (typeof args[1] === 'string' && args[1].includes('"errKind"')) resolve();
    return value;
  }));
  disconnected.destroy();
  await recorded;
  assert.equal((await last()).errKind, 'cancel');
  const upload = await g.uploading(key);
  await g.manage('DELETE', id); upload.destroy();
  assert.equal((await last()).errKind, 'cancel');
  const output = JSON.stringify([await get(), logs, errors]);
  for (const marker of [key,id,budget.key,budget.id,g.admin,g.prompt,g.reply,account,p.secret,q.secret,
    g.config.providers[0].baseURL, g.usage().find(r => r.planAccount).planAccount]) assert.ok(!output.includes(marker));
});

test('C8 整组超时与已有首字节后的空闲超时', async t => {
  const groupMs = 12500, idleMs = 3750;
  let now = 100000;
  const g = await setup(t, ['openai'], { memoryOnly: true, now: () => now, groupMs, idleMs });
  const { key } = await g.issue({ runId: 'timeouts' }), clock = deadlines(t, groupMs, idleMs);
  for (const hasByte of [false,true]) {
    await g.raw('/_vpsc/cool', 'POST', { 'x-vpsc-token': g.admin }, { all: true });
    const arrived = new Promise(resolve => { g.hosts[0].respond = res => {
      now += 5; if (hasByte) res.write('{'); else res.flushHeaders(); resolve();
    }; });
    const received = hasByte && clock.armed(idleMs);
    const result = g.post(key);
    await arrived; if (received) await received;
    const wait = hasByte ? idleMs : groupMs;
    now += wait; clock.tick(wait);
    assert.equal((await result).status, hasByte ? 502 : 504);
    const row = g.usage().at(-1);
    assert.equal(row.errKind, 'timeout'); assert.equal(row.ttfbMs, hasByte ? 5 : null);
  }
});

test('C8 管理接口按单截断、拒绝额外参数、旧行与全量汇总', async t => {
  const g = await setup(t, [], { memoryOnly: true, now: () => 1000 });
  const marker = randomUUID(), data = [];
  for (let i = 204; i >= 0; i--) data.push({ t: 1000 + i, runId: 7, elapsedMs: i ? 1 : 300, input: 1,
    keyId: marker, host: marker + '.invalid', email: marker + '@example.invalid', planAccount: marker, prompt: marker });
  data.push({ t: 1210, runId: 'other', input: 12345 });
  const original = data.map(r => JSON.stringify(r)).join('\n') + '\n';
  writeText(g.file('gateway-usage.jsonl'), original);
  const req = q => g.raw('/_vpsc/trace' + q, 'GET', { 'x-vpsc-token': g.admin });
  assert.equal((await g.raw('/_vpsc/trace?runId=7','GET', {})).status, 401);
  for (const suffix of ['', '?runId=', '?day=2026-12-07','?keyId=' + marker,'?runId=7&day=t','?runId=7&runId=7']) {
    const bad = await req(suffix); assert.equal(bad.status, 400); assert.ok(!(await bad.text()).includes(marker));
  }
  const tr = await (await req('?runId=7')).json();
  assert.equal(tr.truncated, true); assert.equal(tr.total, 205);
  assert.deepEqual(tr.rows.map(r => r.t), Array.from({ length: 200 }, (_,i) => 1005 + i));
  assert.ok(tr.rows.every(r => r.ttfbMs === null && r.errKind === null && r.peak === undefined && r.input === 1));
  assert.deepEqual(tr.summary, { requests: 205, errors: {}, slowest: 0, ttfbP50: null, ttfbMax: null, busyMs: 300, firstAt: 1000, lastAt: 1300,
    inputTotal: 205, cacheRead: 0, cacheHitRate: 0 });
  assert.ok(!JSON.stringify(tr).includes(marker));
  assert.equal(fs.readFileSync(g.file('gateway-usage.jsonl'), 'utf8'), original);
});

test('SSE 仅在事件结束时解码，跨块中文和混合换行不会截断，单帧重置限额', () => {
  const usage = core.blankUsage();
  const parser = core.sseUsage(usage, 'openai');
  const frames = 'data: {"msg":"测试😀"}\r\n\r\ndata: {"usage":{"prompt_tokens":21}}\n\r\ndata: [DONE]';
  let out = '';
  for (const b of Buffer.from(frames)) out += parser.push(Buffer.from([b]));
  const end = parser.end();
  assert.equal(out + end.tail, frames);
  assert.equal(end.seen, true);
  assert.equal(usage.input, 21);
  const next = core.sseUsage(core.blankUsage(), 'openai');
  const frame = Buffer.alloc(4 * 1024 * 1024 - 2, 65);
  for (let i = 0; i < 2; i++) {
    assert.equal(next.push(frame), '');
    assert.equal(next.push(Buffer.from('\n\n')).length, frame.length + 2);
  }
  assert.throws(() => next.push(Buffer.from('a\n'.repeat(65537))), /行数过多/);
});

for (const stream of [true, false]) test((stream ? 'SSE' : 'JSON') + ' 上游正文过大时中断，记失败且不能重放给第二家', async t => {
  const g = await setup(t, ['openai', 'openai'], { memoryOnly: true });
  const { key } = await g.issue();
  g.hosts[0].respond = res => {
    const part = Buffer.alloc(1024 * 1024, 32);
    res.write(stream ? 'data: {"msg":"ok"}\n\ndata: ' : '{');
    for (let i = 0; i < (stream ? 4 : 32); i++) res.write(part);
    res.end(stream ? '[DONE]\n\n' : '}');
  };
  const r = await g.post(key, 'openai', { stream });
  assert.equal(r.status, stream ? 200 : 502);
  const text = await r.text();
  assert.match(text, /gateway_error/);
  assert.ok(text.length < 500);
  assert.equal(g.hosts[1].calls.length, 0);
  assert.deepEqual(g.usage().map(row => [row.status, row.attempts]), [[502, 1]]);
});

test('认证前拒绝只记内存计数，有归属的吊销、过期和成功请求仍逐条结算', async t => {
  const g = await setup(t);
  const good = await g.issue(), old = await g.issue({ expiresAt: Date.now() - 1 });
  const state = g.file('gateway-state.json'), usage = g.file('gateway-usage.jsonl');
  const original = fs.statSync(state, { bigint: true });
  for (let i = 0; i < 3; i++) {
    assert.equal((await g.post('unknown')).status, 401);
    assert.equal((await g.post(good.key, 'openai', {}, { origin: 'https://example.invalid' })).status, 403);
  }
  const status = await g.status();
  assert.equal(status.rejectedBeforeAuth, 6);
  assert.equal(status.daily.requests, 0);
  assert.equal(fs.existsSync(usage) && fs.statSync(usage).size > 0, false);
  const after = fs.statSync(state, { bigint: true });
  assert.deepEqual([after.ino, after.mtimeNs], [original.ino, original.mtimeNs]);
  assert.equal((await g.post(old.key)).status, 401);
  assert.equal((await g.post(good.key)).status, 200);
  await g.manage('DELETE', good.id);
  assert.equal((await g.post(good.key)).status, 401);
  assert.deepEqual(g.usage().map(r => [r.keyId, r.status]), [[old.id, 401], [good.id, 200], [good.id, 401]]);
  assert.equal((await g.status()).daily.requests, 3);
});

test('用量和轨迹查询分块读取，跨块 UTF-8、坏行、未提交尾行、并发新增不影响当次统计', async t => {
  const g = await setup(t, [], { memoryOnly: true, now: () => 1000 });
  const file = g.file('gateway-usage.jsonl'), runId = '跨块😀';
  const row = JSON.stringify({ t: 1000, runId, input: 123 });
  const line = ' '.repeat(65535 - row.indexOf(runId)) + row;
  writeText(file, line + '\n{bad}\n' + row + '\n' + row);
  const get = async route => (await g.raw('/_vpsc/' + route + '?runId=' + encodeURIComponent(runId), 'GET', { 'x-vpsc-token': g.admin })).json();
  const read = fs.readFileSync, chunk = fs.readSync;
  const size = fs.statSync(file).size;
  let seen = 0;
  t.mock.method(fs, 'readFileSync', (f, ...args) => {
    if (f === file || typeof f === 'number' && fs.fstatSync(f).size === size) throw Error('不应整读');
    return read(f, ...args);
  });
  t.mock.method(fs, 'readSync', (fd, ...args) => {
    const result = chunk(fd, ...args);
    if (fs.fstatSync(fd).size === size && !seen++) fs.appendFileSync(file, '\n');
    return result;
  });
  const sum = await get('usage');
  assert.equal(sum.requests, 2);
  assert.equal(sum.input, 246);
  assert.equal((await get('trace')).summary.requests, 3);
  assert.equal((await get('usage')).input, 369);
});

test('L3-14：探测期间密钥被更换则作废探测结果；20 MiB 用量文件 usageText 只读尾部 1 MiB', async t => {
  const gw = require('../gateway.js');

  // 正例 1：可控 Promise 模拟探测在途时密钥被更换，旧探测的 200 结果不被采用
  let resolveProbe;
  let probeCalls = 0;
  let clockNow = 10_000;
  const g = await setup(t, ['anthropic'], {
    now: () => clockNow,
    probeFn: async (p) => {
      probeCalls++;
      if (probeCalls === 1) return { status: 401 }; // 初始加载：鉴权失败进入冷却
      if (probeCalls === 2) {
        return new Promise((resolve) => { resolveProbe = () => resolve({ status: 200 }); });
      }
      return { status: 200 };
    },
  });
  const st0 = await g.status();
  assert.equal(st0.providers.p0.lastSuccessAt, null);
  clockNow += 1000;
  const reloading = g.reload();
  while (!resolveProbe) await new Promise((r) => setImmediate(r));
  // 探测返回前在磁盘上更换 p0.key
  fs.writeFileSync(g.file('p0.key'), 'rotated-secret-key\n', { mode: 0o600 });
  resolveProbe();
  await reloading;
  const stAfter = await g.status();
  assert.equal(stAfter.providers.p0.lastSuccessAt, null, '探测期间换密钥后，旧探测的 200 结果不得写入 lastSuccessAt');

  // 反例 1：密钥未变时重新探测，正常记录 lastSuccessAt 并恢复可用
  clockNow += 1000;
  await g.reload();
  const stOk = await g.status();
  assert.equal(stOk.providers.p0.lastSuccessAt, clockNow);
  assert.equal(stOk.providers.p0.available, true);

  // 正例 2：20 MiB 用量文件，usageText 只读尾部 1 MiB（通过 spy 统计读取字节数）
  const bigDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-gw-big-'));
  t.after(() => fs.rmSync(bigDir, { recursive: true, force: true }));
  const bigFile = path.join(bigDir, 'gateway-usage.jsonl');
  const filler = 'x'.repeat(1024 * 1024 - 1) + '\n';
  const fd = fs.openSync(bigFile, 'w', 0o600);
  try {
    for (let i = 0; i < 20; i++) fs.writeSync(fd, filler);
    fs.writeSync(fd, '{"t":9999,"tail":true}\n');
  } finally { fs.closeSync(fd); }
  const bigSize = fs.statSync(bigFile).size;
  assert.ok(bigSize > 20 * 1024 * 1024);

  let bytesReadTotal = 0;
  const origReadSync = fs.readSync;
  t.mock.method(fs, 'readSync', function (f, buf, off, len, pos) {
    const n = origReadSync.call(fs, f, buf, off, len, pos);
    bytesReadTotal += n;
    return n;
  });
  const tail = gw.usageText(bigDir);
  t.mock.restoreAll();
  assert.ok(bytesReadTotal <= gw.USAGE_TAIL_BYTES, `读取字节应 <= 1 MiB，实际 ${bytesReadTotal}`);
  assert.ok(tail.endsWith('{"t":9999,"tail":true}\n'));

  // 反例 2：小用量文件完整读取；privateText 默认超过 20 MiB 拒读
  const smallDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-gw-small-'));
  t.after(() => fs.rmSync(smallDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(smallDir, 'gateway-usage.jsonl'), '{"t":1}\n{"t":2}\n', { mode: 0o600 });
  assert.equal(gw.usageText(smallDir), '{"t":1}\n{"t":2}\n');
  assert.throws(() => gw.privateText(bigFile), 'privateText 应拒绝超出默认 20 MiB 上限的大文件');
});

test('L3-15：上游发完响应头后不发正文触发首字节超时（注入计时器无 sleep）；私有凭据黑名单含大小写与新条目', async t => {
  const gw = require('../gateway.js');

  // 正例 1：上游发 200 响应头后卡住不发 body -> 触发注入的首字节计时器 -> 立即中止上游并按超时失败路径处理
  const timers = [];
  let headSent;
  const headReady = new Promise((r) => { headSent = r; });
  const g = await setup(t, ['anthropic'], {
    firstByteMs: 120000,
    schedule: (fn, ms) => {
      const rec = { fn, ms, cancelled: false };
      timers.push(rec);
      return () => { rec.cancelled = true; };
    },
  });
  let stalledRes;
  g.hosts[0].respond = (res) => {
    stalledRes = res;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.flushHeaders();
    headSent();
  };
  const { key } = await g.issue();
  const reqPromise = g.post(key, 'anthropic', { stream: true });
  await headReady;
  while (!timers.length) await new Promise((r) => setImmediate(r));
  assert.equal(timers[0].ms, 120000);
  timers[0].fn(); // 同步触发首字节超时，不 sleep
  const timedOutRes = await reqPromise;
  stalledRes?.destroy();
  assert.equal(timedOutRes.status, 503);
  const stAfter = await g.status();
  assert.ok(stAfter.providers.p0.cooldown, '首字节超时后应触发上游冷却');

  // 反例 1：正常流式响应收到首块后取消首字节计时器并正常返回
  await g.manage('POST', 'cool', { all: true });
  timers.length = 0;
  g.hosts[0].respond = (res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":5}}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n');
  };
  const okRes = await g.post(key, 'anthropic', { stream: true });
  assert.equal(okRes.status, 200);
  await okRes.text();
  assert.equal(timers.length, 1);
  assert.equal(timers[0].cancelled, true, '收到首块正文后必须取消首字节超时计时器');

  // 正例 2：私有文件黑名单检查（Windows 大小写 Auth.json、*.token、fec.key、vnc.pass）
  assert.equal(gw.isPrivateCredentialPath('C:\\Users\\demo\\Auth.json', 'win32'), true);
  assert.equal(gw.isPrivateCredentialPath('C:\\Users\\demo\\AUTH.JSON', 'win32'), true);
  assert.equal(gw.isPrivateCredentialPath('/home/u/Auth.json', 'linux'), true);
  assert.equal(gw.isPrivateCredentialPath('/home/u/x.token', 'linux'), true);
  assert.equal(gw.isPrivateCredentialPath('C:\\Users\\demo\\caller.TOKEN', 'win32'), true);
  assert.equal(gw.isPrivateCredentialPath('/home/u/.config/vpsc/fec.key', 'linux'), true);
  assert.equal(gw.isPrivateCredentialPath('/home/u/.config/vpsc/vnc.pass', 'linux'), true);

  // 反例 2：普通 key 文件不判为私有
  assert.equal(gw.isPrivateCredentialPath('/home/u/.config/vpsc/p0.key', 'linux'), false);
  assert.equal(gw.isPrivateCredentialPath('C:\\Users\\demo\\openai.key', 'win32'), false);
});
