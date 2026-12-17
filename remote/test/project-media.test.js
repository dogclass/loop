'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const { spawnSync } = require('node:child_process');
const platform = require('../platform/index.js');
const { connect } = require('./fixtures/http-wire.js');
const { projectMedia } = require('../../local/project-media.js');
const tools = require('../../local/media-tools.js');

// 真走 server.js 的 Host、来源、鉴权、方法和 HTTP 解析。替换窗口身份、系统打开和后台服务，不开端口。
async function setup(t) {
  require('./fixtures/loop-io.js')(platform, (obj, key, fn) => t.mock.method(obj, key, fn));
  const temp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'loop-video-')));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 }));
  const root = path.join(temp, '素材'), other = root + '-old', state = path.join(temp, 'state');
  for (const d of [root, other, state]) fs.mkdirSync(d);
  const register = projects => platform.privateWrite(path.join(state, 'node.json'), JSON.stringify({ projects }));
  register([{ id: 'movie', path: root }]);
  const file = require.resolve('../../local/server.js'), real = require('node:module').createRequire(file);
  let server, ready;
  const opened = [];
  const mocks = {
    './edition.js': { loop: true, EDITION: 'loop', DEFAULTS: { control: 'local' }, ROOT: temp, CONFIG_FILE: path.join(temp, 'empty'), CONTROL_DIR: state },
    './caller-auth.js': { callerAuth: () => ({ hostname: 'localhost', diagnosticHeaders: {},
      authorized: req => req.headers['x-test-window'] === 'yes', cli: req => req.headers['x-test-cli'] === 'yes' }) },
    './window-sign.js': { windowSigner: () => ({}) }, './update.js': () => null,
    './node-console.js': { controller: () => ({ bootstrap() {} }) },
    './project-media.js': { projectMedia: opts => projectMedia({ ...opts, open: file => opened.push(file) }) },
    child_process: { spawn: () => new EventEmitter() },
    http: { ...http, createServer(fn) {
      server = http.createServer(fn);
      server.listen = (_port, _host, cb) => { ready = cb(); };
      return server;
    } },
  };
  require('node:vm').runInNewContext(fs.readFileSync(file, 'utf8'), {
    __dirname: path.dirname(file), require: id => Object.hasOwn(mocks, id) ? mocks[id] : real(id),
    URL, console, Buffer, setTimeout, clearTimeout, setInterval: () => ({ unref() {} }),
    process: { argv: ['node', '--no-open'], env: {}, platform: process.platform, on() {} },
  }, { filename: file });
  await ready;
  function request(route, { method = 'GET', headers, body } = {}) {
    return new Promise((resolve, reject) => {
      const req = http.request({ createConnection: () => connect(server), path: '/api/media/' + route, method,
        headers: { host: '127.0.0.1:3900', 'x-test-window': 'yes', ...(body && { 'content-type': 'application/json' }), ...headers } }, res => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, bytes: Buffer.concat(chunks),
          json: () => JSON.parse(Buffer.concat(chunks).toString()) }));
        res.on('error', reject);
      });
      req.on('error', reject);
      req.end(body && JSON.stringify(body));
    });
  }
  const read = (rel, headers, project = 'movie', method = 'GET') =>
    request('file?' + new URLSearchParams({ project, path: rel, root: other }), { headers, method });
  const post = (route, body, headers) => request(route, { method: 'POST', body: { project: 'movie', ...body }, headers });
  return { root, other, state, read, request, post, register, opened, server };
}

test('窗口内播放只读登记目录，继承本机鉴权和来源限制；撤掉登记立即失效', async t => {
  const { root, other, read, request, register } = await setup(t);
  const rel = '第 3 集 & 40% #1.MP4';
  fs.writeFileSync(path.join(root, rel), 'inside');
  fs.writeFileSync(path.join(other, rel), 'outside');
  assert.equal((await read(rel, { 'x-test-window': 'no' })).status, 401);
  for (const headers of [{ 'x-test-cli': 'yes' }, { host: 'example.invalid' }, { origin: 'https://example.invalid' }, { 'sec-fetch-site': 'cross-site' }])
    assert.equal((await read(rel, headers)).status, 403);
  assert.equal((await request('files?project=movie', { headers: { 'x-test-window': 'no' } })).status, 401);
  assert.equal((await read(rel, {}, 'other')).status, 403);
  assert.equal((await read(rel, {}, other)).status, 403);
  const r = await read(rel);
  assert.equal(r.status, 200);
  assert.equal(r.bytes.toString(), 'inside');
  assert.equal(r.headers['content-type'], 'video/mp4');
  assert.equal(r.headers['x-content-type-options'], 'nosniff');
  assert.equal(r.headers['accept-ranges'], 'bytes');
  assert.match(r.headers['content-security-policy'], /sandbox/);
  assert.equal(r.headers['content-range'], undefined);
  const head = await read(rel, {}, 'movie', 'HEAD');
  assert.equal(head.status, 200);
  assert.equal(head.bytes.length, 0);
  assert.equal(head.headers['content-length'], '6');
  assert.equal(head.headers.etag, r.headers.etag);
  fs.utimesSync(path.join(root, rel), 123, 456);
  assert.notEqual((await read(rel)).headers.etag, r.headers.etag);
  register([]);
  assert.equal((await read(rel)).status, 403);
});

test('字节范围支持末尾、单字节、开放结尾、截短、空文件和大文件；坏范围返回 416', async t => {
  const { root, read } = await setup(t);
  const rel = '视频.webm', bytes = Buffer.from([0, 1, 2, 3, 140, 255, 6, 7, 8, 9]);
  fs.writeFileSync(path.join(root, rel), bytes);
  for (const [range, a, b] of [['bytes=0-0', 0, 0], ['bytes=0-', 0, 9], ['bytes=2-6', 2, 6], ['bytes=9-', 9, 9],
    ['bytes=6-9999', 6, 9], ['bytes=-3', 7, 9], ['bytes=-10', 0, 9], ['bytes=-100', 0, 9], ['BYTES=01-03', 1, 3]]) {
    const r = await read(rel, { range });
    assert.equal(r.status, 206, range);
    assert.equal(r.headers['content-range'], 'bytes ' + a + '-' + b + '/10');
    assert.equal(r.headers['content-length'], String(b - a + 1));
    assert.equal(r.headers['accept-ranges'], 'bytes');
    assert.equal(r.headers['content-type'], 'video/webm');
    assert.deepEqual(r.bytes, bytes.subarray(a, b + 1));
  }
  for (const range of ['', 'bytes=-', 'bytes=-0', 'bytes=10-', 'bytes=100-101', 'bytes=6-5', 'bytes=-1-4', 'bytes=0-2,4-6',
    'bits=1-2', 'bytes=one-two', 'bytes=0.5-2', 'bytes=1', 'bytes=1-2x', 'bytes=2--4', 'bytes=+1-2', 'bytes=9007199254740993-']) {
    const r = await read(rel, { range });
    assert.equal(r.status, 416, range);
    assert.equal(r.headers['content-range'], 'bytes */10');
    assert.equal(r.bytes.length, 0);
  }
  fs.writeFileSync(path.join(root, rel), '');
  assert.equal((await read(rel)).status, 200);
  const empty = await read(rel, { range: 'bytes=0-' });
  assert.equal(empty.status, 416);
  assert.equal(empty.headers['content-range'], 'bytes */0');
  // Windows 的文件系统不一定默认稀疏，不能为了测偏移量真占用几 GB 磁盘。
  const big = (process.platform === 'win32' ? 2 ** 20 : 2 ** 32) + 123, fd = fs.openSync(path.join(root, rel), 'r+');
  try { fs.writeSync(fd, bytes, 0, bytes.length, big); } finally { fs.closeSync(fd); }
  const tail = await read(rel, { range: 'bytes=' + big + '-' });
  assert.equal(tail.status, 206);
  assert.deepEqual(tail.bytes, bytes);
});

test('连续拖动进度条时，中途断开的旧请求释放文件，下一个请求从新位置接着读', { timeout: 10000 }, async t => {
  const { root, read, server } = await setup(t);
  const file = path.join(root, 'long.mp4'), data = Buffer.alloc(2 ** 21, 17);
  data.write('tail', data.length - 4);
  fs.writeFileSync(file, data);
  const create = fs.createReadStream, streams = [];
  t.mock.method(fs, 'createReadStream', (name, opts) => {
    const stream = create(name, opts);
    if (name === file) streams.push({ stream, closed: new Promise(resolve => stream.once('close', resolve)) });
    return stream;
  });
  for (const start of [0, 2 ** 20, 1234]) {
    const head = await new Promise((resolve, reject) => {
      const socket = connect(server);
      const req = http.request({ createConnection: () => socket, path: '/api/media/file?project=movie&path=long.mp4',
        headers: { host: '127.0.0.1:3900', 'x-test-window': 'yes', range: 'bytes=' + start + '-' } }, res => {
        res.on('error', reject);
        res.once('data', chunk => {
          resolve({ status: res.statusCode, range: res.headers['content-range'], chunk });
          socket.peer.destroy();
          req.destroy();
        });
      });
      req.on('error', reject);
      req.end();
    });
    assert.equal(head.status, 206);
    assert.equal(head.range, 'bytes ' + start + '-' + (data.length - 1) + '/' + data.length);
    assert.deepEqual(head.chunk, data.subarray(start, start + head.chunk.length));
  }
  assert.equal(streams.length, 3);
  await Promise.all(streams.map(x => x.closed));
  for (const { stream } of streams) {
    assert.equal(stream.fd, null);
    assert.ok(stream.bytesRead < data.length - stream.start, '不能继续读完整个视频');
  }
  assert.equal((await read('long.mp4', { range: 'bytes=-4' })).bytes.toString(), 'tail');
});

test('只补回本机这个项目、这张单的片单和结果，重开窗口不需要存任务全文', async t => {
  const { state, request, register } = await setup(t);
  const recipe = { id: 'denoise', files: ['原片/第3集.mp4'], opts: { strength: 'strong' }, extra: '不应返给预览' };
  const recipeRun = { id: recipe.id, notes: ['保留了原画面'] };
  const one = { node: 'local-pc', project: 'movie', id: 'shot', prompt: '任务说明', recipe, recipeRun, log: '运行记录' };
  fs.mkdirSync(path.join(state, 'flow'));
  require('../jsonfile.js').writeJson(path.join(state, 'flow/jobs.json'), [
    one, { ...one, id: 'another', recipeRun: { id: recipe.id, handoff: true } },
    { ...one, id: 'plain', recipe: undefined, recipeRun: undefined },
    { ...one, id: 'invalid', recipe: { id: recipe.id, files: ['../外面.mov', 'D:/别处.mp4', 'NUL.mov', 'secrets/片.mp4', 'a.txt'] } },
    { ...one, id: 'offsite', node: 'other' }, { ...one, id: 'other', project: 'elsewhere' },
  ]);
  const job = 'job?project=movie&job=';
  const shot = await request(job + 'shot');
  assert.deepEqual(shot.json(), { id: 'shot', project: 'movie', recipe: { id: recipe.id, files: recipe.files, asked: true }, recipeRun });
  assert.doesNotMatch(JSON.stringify(shot.json()), /不应返给预览/, '补的要求只给记号不给原话');
  assert.deepEqual((await request(job + 'another')).json().recipeRun, { id: recipe.id, handoff: true });
  assert.deepEqual((await request(job + 'plain')).json(), { id: 'plain', project: 'movie' });
  assert.deepEqual((await request(job + 'invalid')).json().recipe.files, []);
  for (const name of ['offsite', 'other', 'missing']) assert.deepEqual((await request(job + name)).json(), {});
  assert.equal((await request(job + '../logs')).status, 400);
  assert.equal((await request(job + 'shot', { headers: { 'x-test-window': 'no' } })).status, 401);
  register([]); assert.equal((await request(job + 'shot')).status, 403);
});

test('回环派单到出片，重开单子仍能用真实详情和本机记录在窗口对比两个文件', async t => {
  const { state, root, request } = await setup(t);
  const flow = require('../flow.js')({ HOME: path.dirname(state), CONF_DIR: state, edition: 'loop', localControl: true },
    { offlineExecutors: true, noTimers: true });
  const node = 'local-pc', project = 'movie', original = '第3集.mp4', result = '第3集-降噪.mp4';
  fs.writeFileSync(path.join(root, original), 'before');
  await flow.nodes.register({ action: 'add', name: node });
  await flow.nodes.handle(node, '/node/hello', { v: 1, node, version: '1', platform: 'win32', sandboxed: 'account',
    concurrency: 4, requiresApproval: true, executors: [{ id: 'codex' }], outputDrop: true, recipes: true, chainInputs: true,
    projects: [{ id: project, path: root, label: '片子', trusted: true }] });
  const body = { node, project, executor: 'codex', mode: 'write', title: '降噪：第3集.mp4', prompt: '给选中的视频降噪。',
    needs_approval: true, recipe: { id: 'denoise', files: [original], opts: { picture: 'no', strength: 'light' } } };
  const [status, job] = await flow.handle('/flow/jobs', 'POST', new URLSearchParams(), () => body, 'console');
  assert.equal(status, 200, job.error);
  const [spec] = (await flow.nodes.handle(node, '/node/poll', { v: 1, running: [] })).jobs;
  assert.deepEqual(spec.recipe, body.recipe);
  const out = path.join(root, '输出', job.id);
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, result), 'after');
  const outputs = await require('../../local/node-hybrid.js').outputs(out);
  await flow.nodes.handle(node, '/node/result', { v: 1, id: job.id, attempt: spec.attempt, status: 'ok', answer: '',
    rounds: 0, files: [], verifies: [], outputs, recipe: { id: 'denoise', notes: ['只降了声音'] } });
  flow._t.saveNow();
  const [, detail] = await flow.handle('/flow/job', 'GET', new URLSearchParams({ id: job.id }), () => ({}), 'console');
  const h = require('./helpers/loop-window.js').fixture({ api: async url => (await request(url.slice('/api/media/'.length))).json() });
  const media = h.load('media', 'detail, job, receipt, url');
  const d = await media.detail(detail);
  assert.match(media.receipt(d), /固定配方直接做好，没用 AI.*只降了声音/s);
  const html = media.job(d, d.outputList).html;
  assert.match(html, /前后对比/);
  assert.ok(html.includes(original));
  const after = html.match(/data-path="([^"]+)"/)[1];
  assert.equal(after, '输出/' + job.id + '/' + result);
  for (const [file, text] of [[original, 'before'], [after, 'after']]) {
    const r = await request(media.url(project, file).slice('/api/media/'.length), { headers: { range: 'bytes=1-' } });
    assert.equal(r.status, 206);
    assert.equal(r.bytes.toString(), text.slice(1));
  }
});

test('不把同名后缀的源代码当作视频提供给播放器', async t => {
  const { root, read, request } = await setup(t);
  fs.writeFileSync(path.join(root, '代码.ts'), 'export const version = 1;');
  const clip = Buffer.alloc(3 * 188);
  for (const i of [0, 188, 376]) clip[i] = 0x47;
  fs.writeFileSync(path.join(root, '录像.ts'), clip);
  assert.equal((await read('代码.ts')).status, 415);
  assert.equal((await read('录像.ts')).headers['content-type'], 'video/mp2t');
  assert.deepEqual((await request('files?project=movie')).json().videos, ['录像.ts']);
});

test('拒绝越界、设备、私密目录、字幕和伪装成媒体的链接；文件夹和预览共用校验', async t => {
  const { root, other, read, request, post, opened } = await setup(t);
  fs.writeFileSync(path.join(other, '片.mp4'), 'outside');
  fs.symlinkSync(other, path.join(root, '跳出'), 'junction');
  if (process.platform !== 'win32') fs.symlinkSync(path.join(other, '片.mp4'), path.join(root, '链接.mp4'));
  const rels = ['../素材-old/片.mp4', 'x/../../片.mp4', 'x/../片.mp4', 'x/./片.mp4', 'x//片.mp4',
    'C:/片.mp4', 'C:片.mp4', '/片.mp4', '\\片.mp4', '..\\片.mp4', '\\\\主机\\共享\\片.mp4', 'a:片.mp4', 'a.mp4:stream.mp4',
    'a\u0000.mp4', 'NUL.mp4', 'pRn .MP4', 'com1.mp4', 'aux/片.mp4', 'lpt².mp4', 'CONOUT$.png',
    '目录./片.mp4', '.git/片.mp4', 'secrets/片.mp4', '跳出/片.mp4', 'test.srt', 'a.exe', 'b.html', 'c.svg', 'd.mp4.cmd'];
  if (process.platform !== 'win32') rels.push('链接.mp4');
  for (const rel of rels) {
    const r = await read(rel);
    assert.ok([400, 403, 415].includes(r.status), rel + ' ' + r.status);
    assert.ok(!r.bytes.toString().includes(other));
  }
  assert.equal((await request('file?project=movie&path=%2e%2e%2f%E7%89%87.mp4')).status, 400);
  assert.equal((await read('不在了.mp4')).status, 404);
  fs.mkdirSync(path.join(root, '目录.mp4'));
  assert.equal((await read('目录.mp4')).status, 403);
  assert.equal((await post('open', { path: '跳出/片.mp4' })).status, 403);
  assert.equal((await post('preview', { job: 'one', path: '跳出/片.mp4' })).status, 403);
  fs.symlinkSync(other, path.join(root, '输出'), 'junction');
  assert.equal((await post('open', { job: 'one' })).status, 403);
  assert.deepEqual(opened, []);
  fs.renameSync(root, root + '-moved');
  fs.symlinkSync(other, root, 'junction');
  assert.equal((await read('片.mp4')).status, 403);
});

test('素材按序号排列、标出最近的视频，只列可用字幕；图片、声音可读，系统打开只用核实过的路径', async t => {
  const { root, other, read, request, post, opened } = await setup(t);
  const out = path.join(root, '输出', 'job-1');
  fs.mkdirSync(path.join(out, '.preview'), { recursive: true });
  fs.mkdirSync(path.join(root, '第1集'));
  fs.symlinkSync(other, path.join(root, '跳出'), 'junction');
  fs.writeFileSync(path.join(other, '秘密.mp4'), 'outside');
  fs.writeFileSync(path.join(out, '.preview', '预览.mp4'), 'part');
  for (const name of ['第10段.mov', '第1集/第2段.mp4', '第1集/第2段.SRT', '翻译.ass', 'a.txt', '图.png', '音频.wav'])
    fs.writeFileSync(path.join(root, name), 'ok');
  fs.utimesSync(path.join(root, '第1集/第2段.mp4'), 10, 10);
  const r = await request('files?project=movie');
  assert.deepEqual(r.json(), { videos: ['第1集/第2段.mp4', '第10段.mov'], recent: '第10段.mov', recentSource: '第10段.mov',
    subtitles: ['第1集/第2段.SRT', '翻译.ass'], truncated: false });
  // 成品比原片新：recent 是成品，recentSource 仍是最近的原片（模板面板据此决定默认选哪个，N2 ⑦ 走查）
  fs.writeFileSync(path.join(out, '第10段-降噪.mp4'), 'done');
  const r2 = (await request('files?project=movie')).json();
  assert.deepEqual([r2.recent, r2.recentSource], ['输出/job-1/第10段-降噪.mp4', '第10段.mov']);
  fs.rmSync(path.join(out, '第10段-降噪.mp4'));
  assert.equal((await read('图.png')).headers['content-type'], 'image/png');
  assert.equal((await read('音频.wav')).headers['content-type'], 'audio/wav');
  assert.equal((await post('open', { path: '第1集/第2段.mp4' })).status, 200);
  assert.equal((await post('open', { job: 'job-1' })).status, 200);
  assert.equal((await post('open', { job: '..' })).status, 400);
  assert.equal((await post('open', { path: 'a.txt' })).status, 415);
  assert.equal((await post('open', { job: 'job-1' }, { 'content-type': 'text/plain' })).status, 415);
  assert.equal((await request('open?project=movie&job=job-1')).status, 405);
  assert.deepEqual(opened, [path.join(root, '第1集/第2段.mp4'), out]);
});

test('本机没有视频工具不下载；预览目录不能是联接点', async t => {
  const { root, other, post } = await setup(t);
  const out = path.join(root, '输出', 'job1'), body = { path: '原片.mov', job: 'job1' };
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(root, body.path), 'video');
  t.mock.method(tools, 'ensure', () => assert.fail('不能下载'));
  const lookup = t.mock.method(tools, 'find', () => null);
  assert.deepEqual((await post('preview', body)).json(), {});
  assert.deepEqual(fs.readdirSync(out), []);
  lookup.mock.mockImplementation(() => ({ ffmpeg: path.join(root, '不存在') }));
  fs.symlinkSync(other, path.join(out, '.preview'), 'junction');
  assert.equal((await post('preview', body)).status, 403);
  assert.deepEqual(fs.readdirSync(other), []);
  assert.equal((await post('preview', { ...body, job: '../bad' })).status, 400);
});

test('两个窗口共用转码，最后一个关掉才停，释放文件且不留下半截预览', async t => {
  const { root, state } = await setup(t);
  const out = path.join(root, '输出', 'shot');
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(root, '大视频.mov'), 'before');
  t.mock.method(tools, 'find', () => ({ ffmpeg: path.join(root, '视频工具') }));
  const started = [];
  t.mock.method(require('node:child_process'), 'spawn', (_bin, _args, opts) => {
    started.push(opts);
    const proc = new EventEmitter();
    fs.writeSync(opts.stdio[1], 'part');
    opts.signal.addEventListener('abort', () => proc.emit('close', null));
    return proc;
  });
  const route = projectMedia({ dir: state, json: () => assert.fail('已关闭的窗口不能再写回复'),
    readBody: async () => ({ project: 'movie', path: '大视频.mov', job: 'shot' }) });
  const windows = [new EventEmitter(), new EventEmitter()];
  const done = windows.map(res => route({ method: 'POST', headers: { 'content-type': 'application/json' } },
    res, new URL('http://localhost/api/media/preview')));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(started.length, 1);
  const [{ signal, stdio }] = started;
  const close = res => { res.destroyed = true; res.emit('close'); };
  close(windows[0]);
  assert.equal(signal.aborted, false);
  assert.ok(fs.fstatSync(stdio[0]).isFile());
  close(windows[1]);
  assert.equal(signal.aborted, true);
  await Promise.all(done);
  for (const fd of stdio.slice(0, 2)) assert.throws(() => fs.fstatSync(fd), { code: 'EBADF' });
  assert.deepEqual(fs.readdirSync(path.join(out, '.preview')), []);
});

test('旧视频工具只接受管道时，仍只读已核对的文件句柄，不把路径和网络交给它', async t => {
  const { root, post } = await setup(t);
  fs.mkdirSync(path.join(root, '输出', 'shot'), { recursive: true });
  fs.writeFileSync(path.join(root, '原片.mov'), 'before');
  t.mock.method(tools, 'find', () => ({ ffmpeg: path.join(root, '视频工具') }));
  const calls = [];
  t.mock.method(require('node:child_process'), 'spawn', (_bin, args, { stdio }) => {
    const proc = new EventEmitter();
    proc.stderr = new EventEmitter();
    calls.push([args[args.indexOf('-protocol_whitelist') + 1], args[args.indexOf('-i') + 1]]);
    assert.ok(!args.join(' ').includes('原片'));
    setImmediate(() => {
      if (calls.length === 1) {
        proc.stderr.emit('data', Buffer.from('fd: Protocol not found'));
        proc.emit('close', 1);
      } else {
        assert.equal(fs.readFileSync(stdio[0], 'utf8'), 'before');
        fs.writeSync(stdio[1], 'after');
        proc.emit('close', 0);
      }
    });
    return proc;
  });
  const r = await post('preview', { job: 'shot', path: '原片.mov' });
  assert.equal(r.status, 200);
  assert.deepEqual(calls, [['fd', 'fd:'], ['pipe', 'pipe:0']]);
  assert.equal(fs.readFileSync(path.join(root, r.json().path), 'utf8'), 'after');
});

test('本机工具可用时，真实转出小尺寸 H.264，重复请求共用预览，坏片不留半截文件', async t => {
  const { root, post, read } = await setup(t);
  const tool = tools.find();
  if (!tool) { t.diagnostic('本机没有视频工具，不能实测转码'); return; }
  const out = path.join(root, '输出', 'shot1'), body = { path: '输出/shot1/视频 1.mov', job: 'shot1' };
  fs.mkdirSync(out, { recursive: true });
  const file = path.join(root, body.path);
  const gen = spawnSync(tool.ffmpeg, ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=blue:size=960x540:rate=4:duration=1', '-c:v', 'mpeg4', file],
    { windowsHide: true, stdio: 'ignore' });
  assert.equal(gen.status, 0, gen.error?.message);
  const [a, b] = await Promise.all([post('preview', body), post('preview', body)]);
  assert.equal(a.status, 200, a.bytes.toString());
  const rel = a.json().path;
  assert.match(rel, /^输出\/shot1\/\.preview\/[a-z0-9]+\.mp4$/);
  assert.equal(b.json().path, rel);
  assert.equal((await read(rel, { range: 'bytes=0-15' })).status, 206);
  const report = path.join(root, '检查结果'), fd = fs.openSync(report, 'wx');
  try {
    const probe = spawnSync(tool.ffprobe, ['-v', 'error', '-show_entries', 'stream=codec_name,width,height', '-of', 'json', path.join(root, rel)],
      { windowsHide: true, stdio: ['ignore', fd, 'ignore'] });
    assert.equal(probe.status, 0);
  } finally { fs.closeSync(fd); }
  const [stream] = JSON.parse(fs.readFileSync(report, 'utf8')).streams;
  assert.equal(stream.codec_name, 'h264');
  assert.ok(stream.width <= 854 && stream.height <= 480);
  assert.equal((await post('preview', body)).json().path, rel);
  fs.writeFileSync(file, 'broken');
  assert.equal((await post('preview', body)).status, 400);
  assert.deepEqual(fs.readdirSync(path.dirname(path.join(root, rel))), [path.basename(rel)]);
});

test('还没开跑的拼接单：节点自己挑片的写明怎么挑，不让人核对一份空清单（N2 ⑦ 走查）', () => {
  const h = require('./helpers/loop-window.js').fixture({ api: async () => ({}) });
  const media = h.load('media', 'detail, job, receipt, url');
  const card = (recipe) => media.receipt({ id: 'j', status: 'running', start: { recipe } });
  assert.match(card({ id: 'concat', files: [], opts: {}, latest: true }), /做过处理的镜头用最新的一版，其余用原片/);
  assert.match(card({ id: 'concat', files: [], opts: {}, useInputs: true }), /上一步的成品按顺序拼起来/);
  assert.match(card({ id: 'denoise', files: ['a.mp4'], opts: {} }), /请核对要处理的文件.*a\.mp4/s);
});

test('电脑补片沿用窗口、同源和登记检查，拒绝路径和旧镜头；缺工具时不写入输出目录', async t => {
  const { root, state, request, register } = await setup(t);
  fs.mkdirSync(path.join(state, 'flow'), { recursive: true });
  const row = { id: 'job1', node: 'local-pc', project: 'movie', status: 'done', recipe: { id: 'concat' },
    shots: [{ reason: '原片坏了' }, { path: '不用补.mp4' }], concat: { open: true } };
  fs.writeFileSync(path.join(state, 'flow', 'jobs.json'), JSON.stringify([row]));
  const submit = (q = {}, headers = {}) => request('shot?' + new URLSearchParams({ project: 'movie', job: 'job1', ext: 'mp4', num: 1, ...q }),
    { method: 'POST', headers: { 'content-type': 'application/octet-stream', ...headers }, body: { path: '不接受本机路径' } });
  assert.equal((await submit({}, { 'x-test-window': 'no' })).status, 401);
  for (const headers of [{ 'x-test-cli': 'yes' }, { origin: 'https://example.invalid' }, { 'sec-fetch-site': 'cross-site' }])
    assert.equal((await submit({}, headers)).status, 403);
  assert.equal((await submit({}, { 'content-type': 'application/json' })).status, 415);
  for (const q of [{ num: 0 }, { num: 1.5 }, { ext: '../mp4' }]) assert.equal((await submit(q)).status, 400);
  for (const q of [{ num: 2 }, { num: 3 }, { job: 'other' }]) assert.equal((await submit(q)).status, 409);
  assert.equal((await submit({ project: 'other' })).status, 403);
  t.mock.method(tools, 'find', () => null);
  const missing = await submit();
  assert.equal(missing.status, 400);
  assert.match(missing.json().error, /找不到视频工具/);
  register([]);
  assert.equal((await submit()).status, 403);
  assert.equal(fs.existsSync(path.join(root, '输出')), false);
});

test('补片预留临时文件和输出副本的空间，超出时拒绝开传，少报或不报大小也不能写满磁盘', async t => {
  const { root, state } = await setup(t);
  fs.mkdirSync(path.join(state, 'flow'), { recursive: true });
  const row = { id: 'mix', node: 'local-pc', project: 'movie', status: 'done', recipe: { id: 'concat' },
    shots: [{ reason: '原片坏了' }], concat: { open: true } };
  fs.writeFileSync(path.join(state, 'flow', 'jobs.json'), JSON.stringify([row]));
  const handler = projectMedia({ dir: state, json: (_, code, result) => [code, result], useShot: assert.fail });
  const url = new URL('http://localhost/api/media/shot?project=movie&job=mix&num=1&ext=mp4');
  const space = t.mock.method(fs.promises, 'statfs', async () => ({ bavail: 12, bsize: 1 }));
  t.mock.method(tools, 'find', () => ({ ffprobe: path.join(state, '不会运行') }));
  for (const length of [8, 1, undefined]) {
    let started = false;
    const req = Readable.from((async function* () {
      started = true;
      yield Buffer.alloc(4); yield Buffer.alloc(4);
    })());
    req.method = 'POST';
    req.headers = { 'content-type': 'application/octet-stream', ...(length && { 'content-length': String(length) }) };
    const [code, result] = await handler(req, {}, url);
    assert.equal(code, 413, result.error);
    assert.match(result.error, /空间不足.*清理|空间不够.*腾/);
    assert.equal(started, length !== 8);
    assert.equal(fs.existsSync(path.join(root, '输出')), false);
  }
  space.mock.mockImplementation(async () => { throw Error('查不到剩余空间'); });
  const upload = length => handler(Object.assign(Readable.from([]), { method: 'POST',
    headers: { 'content-type': 'application/octet-stream', 'content-length': String(length) } }), {}, url);
  const [limited, help] = await upload(2 * 1024 ** 3 + 1);
  assert.equal(limited, 413);
  assert.match(help.error, /不超过 2 GB/);
  t.mock.method(fs.promises, 'mkdtemp', async () => { throw Object.assign(Error('disk full'), { code: 'ENOSPC' }); });
  const [full, msg] = await upload(1);
  assert.equal(full, 413);
  assert.match(msg.error, /磁盘空间不足.*清理/);
  assert.equal(fs.existsSync(path.join(root, '输出')), false);
});
