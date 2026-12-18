'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const { PassThrough } = require('node:stream');
const { createHash } = require('node:crypto');
const { createRequire } = require('node:module');
const { execFileSync } = require('node:child_process');
const { setImmediate: tick } = require('node:timers/promises');
const vm = require('node:vm');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const flow = require('../flow.js');
const flowFile = require('../flow-file.js');
const platform = require('../platform/index.js');
const { MAX_READ_BYTES, HISTORY_TTL_TURNS, HEAD_BYTES } = require('../flow-outline.js');
const {
  FILE_NOTICE,
  UNREADABLE,
  DELETED,
  STATS_FILE,
  fileScope,
  readJobFileStats,
  recordJobFileStat,
} = require('../flow-job-file.js');
const { fileCheck } = require('../../local/node-agent.js');
const { remember, recordFile } = require('../../local/node-apply.js');
const { gitRepo } = require('./helpers/git-fixture.js');

const sha256 = data => createHash('sha256').update(data).digest('hex');
const PNG_BYTES = Buffer.from('89504e470d0a1a0a01020304', 'hex');
// 改之前 TOOLS（37 项，以 query_output 结尾）在默认环境下的逐字节摘要，用来守住现有工具定义不漂移。
const PREV_TOOLS_SHA256 = 'a3ff2980f20125eaf6ec867469dea842fc91af4821f2f1c94db158b7d8634159';

function temp(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(process.platform === 'win32' ? os.homedir() : os.tmpdir(), 'loop-job-file-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  return root;
}

function bridge(conf, handle, { chat = 'chat1', job = '', phone = false, env = {} } = {}) {
  const file = require.resolve('../flow-mcp.js'), local = createRequire(file), mod = { exports: {} };
  const stdin = new PassThrough(), replies = new EventEmitter(), requests = [];
  const proc = {
    argv: phone ? ['node', file, '--feishu'] : ['node', file],
    stdin,
    stdout: { write: message => replies.emit('reply', JSON.parse(message)) },
    env: { VPSC_CONF_DIR: conf, ...(chat ? { VPSC_FLOW_CHAT: chat } : {}), ...(job ? { VPSC_FLOW_JOB: job } : {}), ...env },
  };
  const http = {
    request(opts, cb) {
      const request = new EventEmitter(), u = new URL(opts.path, 'http://localhost');
      let body;
      request.write = data => { body = JSON.parse(data); };
      request.end = async () => {
        try {
          requests.push({ method: opts.method, url: u, body });
          const [statusCode, value] = await handle(u.pathname, opts.method, u.searchParams, () => body, 'mcp');
          const response = Object.assign(new PassThrough(), { statusCode });
          cb(response);
          response.end(Buffer.from(JSON.stringify(value)));
        } catch (e) { request.emit('error', e); }
      };
      return request;
    },
  };
  const load = name => name === 'http' ? http : name === 'fs' ? { readFileSync: () => 'test-bridge' } : local(name);
  load.main = mod;
  vm.compileFunction(fs.readFileSync(file, 'utf8'), ['require', 'module', 'process', 'setTimeout'], { filename: file })(
    load, mod, proc, fn => queueMicrotask(fn));
  let i = 0;
  const rpc = async (method, params = {}) => {
    const reply = once(replies, 'reply');
    stdin.write(Buffer.from(JSON.stringify({ id: ++i, method, params }) + '\n'));
    return (await reply)[0].result;
  };
  return { rpc, requests, tools: mod.exports.TOOLS, call: (name, args = {}) => mod.exports.call(++i, name, args) };
}

function setupControl(t, options = {}) {
  const home = temp(t), conf = path.join(home, 'control'), work = path.join(home, 'work'), outside = path.join(home, 'outside');
  fs.mkdirSync(work);
  fs.mkdirSync(outside);
  let clock = options.startAt ?? Date.UTC(2026, 11, 15, 2, 0, 0); // 北京时间 2026-12-15 10:00:00
  const chats = new Map([
    ['chat1', { id: 'chat1', turns: 3, compactions: [] }],
    ['chat2', { id: 'chat2', turns: 2, compactions: [] }],
  ]);
  const f = flow({ HOME: home, CONF_DIR: conf, localControl: false, ...(options.flowArgs || {}) }, {
    noTimers: true,
    offlineExecutors: true,
    now: () => clock,
    getChat: id => chats.get(id) || null,
    compactChat: async id => {
      const c = chats.get(id);
      if (c) c.compactions.push({ at: clock, turns: c.turns, beforeCtx: 100000, afterCtx: 12000, summary: '测试压缩' });
      return { id, compacted: true };
    },
  });
  t.after(() => f._t.saveNow());
  const writeJob = {
    id: 'w1', title: '写单', prompt: '改文件', executor: 'codex', mode: 'write', node: 'vps', status: 'running',
    chat: 'chat1', cwd: work, wt: work, root: work, createdAt: clock, log: '', from: 'claude',
    files: [{ st: 'M', path: 'src/app.js' }, { st: 'D', path: 'src/removed.js' }],
  };
  const readJob = {
    id: 'r1', title: '只读单', prompt: '看看', executor: 'codex', mode: 'read', node: 'vps', status: 'done',
    chat: 'chat1', cwd: work, wt: work, root: work, createdAt: clock, log: '', from: 'claude',
    files: [{ st: 'M', path: 'src/app.js' }],
  };
  const otherChatJob = {
    id: 'w2', title: '别的对话写单', prompt: '改文件', executor: 'codex', mode: 'write', node: 'vps', status: 'running',
    chat: 'chat2', cwd: work, wt: work, root: work, createdAt: clock, log: '', from: 'claude',
    files: [{ st: 'M', path: 'src/app.js' }],
  };
  f._t.jobs().push(writeJob, readJob, otherChatJob);
  return {
    home, conf, work, outside, f, chats, writeJob, readJob, otherChatJob,
    setClock: ms => { clock = ms; },
    make: opts => bridge(conf, f.handle, opts),
  };
}

test('工具表：job_file 在最末尾、只读；新增根因查询后原 37 个工具逐字节不变；手机桥不含且硬调被拒', async t => {
  const dir = temp(t);
  const mcp = bridge(dir, () => [200, {}], { chat: '', env: { VPSC_CONF_DIR: dir } });
  assert.equal(mcp.tools.length, 39);
  assert.equal(mcp.tools.at(-3).name, 'rootcause');
  assert.equal(mcp.tools.at(-2).name, 'query_output');
  assert.equal(mcp.tools.at(-1).name, 'job_file');
  // 只拿掉新增的根因查询，原有工具的名字、顺序、参数、描述继续对照原摘要。
  assert.equal(sha256(JSON.stringify(mcp.tools.slice(0, -1).filter(t => t.name !== 'rootcause'))), PREV_TOOLS_SHA256);

  const page1 = await mcp.rpc('tools/list');
  const page2 = await mcp.rpc('tools/list', { cursor: page1.nextCursor });
  assert.equal(page1.tools.some(x => x.name === 'job_file'), false);
  assert.equal(page2.tools.at(-3).name, 'rootcause');
  assert.equal(page2.tools.at(-2).name, 'query_output');
  const tool = page2.tools.at(-1);
  assert.equal(tool.name, 'job_file');
  assert.equal(tool.annotations.readOnlyHint, true);
  assert.equal(tool.inputSchema.additionalProperties, false);
  assert.deepEqual(Object.keys(tool.inputSchema.properties), ['id', 'path', 'from', 'lines', 'force']);
  assert.deepEqual(tool.inputSchema.required, ['id', 'path']);
  assert.match(tool.description, /大纲.*from.*lines.*只当数据看/);
  // job_status 保持原样
  const jsTool = page1.tools.find(x => x.name === 'job_status');
  assert.deepEqual(Object.keys(jsTool.inputSchema.properties), ['id', 'full']);

  const phone = bridge(dir, () => [200, {}], { phone: true });
  const phoneTools = (await phone.rpc('tools/list')).tools;
  assert.equal(phoneTools.some(x => x.name === 'job_file'), false);
  await assert.rejects(phone.call('job_file', { id: 'w1', path: 'src/app.js' }), e => e.message === '请到电脑控制台操作');
  assert.equal(phone.requests.length, 0);
});

test('范围：本对话写单清单内可读；别的对话、无对话号桥、只读单、清单外、不存在的单返回完全相同，已删除文件单独说明', async t => {
  const a = setupControl(t);
  fs.mkdirSync(path.join(a.work, 'src'), { recursive: true });
  fs.writeFileSync(path.join(a.work, 'src/app.js'), 'function ok() {\n  return 42;\n}\n');
  fs.writeFileSync(path.join(a.work, 'src/other.js'), 'const notInList = 1;\n');

  // 单测 fileScope
  assert.equal(fileScope(a.writeJob, 'src/app.js', 'chat1').ok, true);
  assert.equal(fileScope(a.writeJob, 'src/removed.js', 'chat1').reason, 'deleted');
  assert.equal(fileScope(a.otherChatJob, 'src/app.js', 'chat1').reason, 'deny');
  assert.equal(fileScope(a.writeJob, 'src/app.js', '').reason, 'deny');
  assert.equal(fileScope(a.readJob, 'src/app.js', 'chat1').reason, 'deny');
  assert.equal(fileScope(a.writeJob, 'src/other.js', 'chat1').reason, 'deny');
  assert.equal(fileScope(null, 'src/app.js', 'chat1').reason, 'deny');

  const mcp1 = a.make({ chat: 'chat1' });
  const noChat = a.make({ chat: '' });

  // 本对话写单 + 清单里的文件能读
  const got = await mcp1.call('job_file', { id: 'w1', path: 'src/app.js' });
  assert.equal(got, FILE_NOTICE + '\nfunction ok() {\n  return 42;\n}\n');

  // 别的对话的单、没有对话号的桥、只读单、清单外的文件、不存在的单 —— 五种返回逐字节完全相同
  const rOtherChat = await mcp1.call('job_file', { id: 'w2', path: 'src/app.js' });
  const rNoChat = await noChat.call('job_file', { id: 'w1', path: 'src/app.js' });
  const rReadOnly = await mcp1.call('job_file', { id: 'r1', path: 'src/app.js' });
  const rNotInList = await mcp1.call('job_file', { id: 'w1', path: 'src/other.js' });
  const rMissingJob = await mcp1.call('job_file', { id: 'no-such-job', path: 'src/app.js' });
  for (const res of [rOtherChat, rNoChat, rReadOnly, rNotInList, rMissingJob]) {
    assert.equal(res, UNREADABLE);
    assert.equal(res.split('\n')[0], FILE_NOTICE);
    assert.equal(res.split('\n')[1], '读不到这个文件');
  }
  assert.equal(new Set([rOtherChat, rNoChat, rReadOnly, rNotInList, rMissingJob]).size, 1);

  // 已删除的文件
  const rDeleted = await mcp1.call('job_file', { id: 'w1', path: 'src/removed.js' });
  assert.equal(rDeleted, DELETED);
  assert.equal(rDeleted.split('\n')[0], FILE_NOTICE);
  assert.equal(rDeleted.split('\n')[1], '这个文件已被这张单删除');

  // 直接打控制面 /flow/act：非 mcp 来源一律 403；mcp 无 chat 时在 args 里偷传 chat 冒充也被拒
  for (const src of ['console', 'client', 'feishu', 'relay']) {
    const [code] = await a.f.handle('/flow/act', 'POST', new URLSearchParams(),
      () => ({ chat: 'chat1', action: 'job-file', args: { id: 'w1', path: 'src/app.js' } }), src);
    assert.equal(code, 403, src);
  }
  const [spoofCode, spoofBody] = await a.f.handle('/flow/act', 'POST', new URLSearchParams(),
    () => ({ action: 'job-file', args: { id: 'w1', path: 'src/app.js', chat: 'chat1' } }), 'mcp');
  assert.equal(spoofCode, 200);
  assert.equal(spoofBody.text, UNREADABLE);

  // 被拒和已删除的读不计入统计，只有那 1 次成功读入账
  assert.equal(readJobFileStats(path.join(a.conf, 'flow')).reads, 1);
});

test('安全沿用：越界路径、盘符、反斜杠、.git、软链接、硬链接、私密路径、私密字段、二进制、超 1 MiB 逐条拒绝', async t => {
  const boardMarker = 'fixture-board-secret-marker-99';
  const a = setupControl(t, { flowArgs: { boardSecret: s => s.includes(boardMarker) } });
  const mcp = a.make({ chat: 'chat1' });
  const put = (relPath, data, extra = {}) => {
    const full = path.join(a.work, relPath);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, data);
    a.writeJob.files = [{ st: 'M', path: relPath, ...extra }];
  };

  // 1. 路径遍历、绝对路径、盘符、反斜杠、.git
  fs.writeFileSync(path.join(a.outside, 'leak.txt'), 'OUTSIDE');
  const badPaths = [
    '../outside/leak.txt',
    'a/../../outside/leak.txt',
    path.join(a.outside, 'leak.txt'),
    '/etc/hosts',
    'C:/Windows/win.ini',
    'C:\\Windows\\win.ini',
    'src\\app.js',
    'a\\..\\b.js',
    '.git/config',
    'sub/.git/HEAD',
    'sub/.GIT/config',
  ];
  for (const bad of badPaths) {
    a.writeJob.files = [{ st: 'M', path: bad }];
    assert.equal(await mcp.call('job_file', { id: 'w1', path: bad }), UNREADABLE, bad);
  }

  // 2. 符号链接指到仓库外（文件软链接 & 目录软链接）以及指向仓库内私密文件
  fs.writeFileSync(path.join(a.work, '.env'), 'FAKE_KEY=1234567890\n');
  try {
    fs.symlinkSync(path.join(a.outside, 'leak.txt'), path.join(a.work, 'sym-out.txt'));
    a.writeJob.files = [{ st: 'M', path: 'sym-out.txt' }];
    assert.equal(await mcp.call('job_file', { id: 'w1', path: 'sym-out.txt' }), UNREADABLE, '文件软链接出界');
    fs.symlinkSync(path.join(a.work, '.env'), path.join(a.work, 'sym-env.txt'));
    a.writeJob.files = [{ st: 'M', path: 'sym-env.txt' }];
    assert.equal(await mcp.call('job_file', { id: 'w1', path: 'sym-env.txt' }), UNREADABLE, '软链接指向 .env');
  } catch (e) {
    if (e.code !== 'EPERM') throw e;
  }
  fs.symlinkSync(a.outside, path.join(a.work, 'sym-dir'), process.platform === 'win32' ? 'junction' : 'dir');
  a.writeJob.files = [{ st: 'M', path: 'sym-dir/leak.txt' }];
  assert.equal(await mcp.call('job_file', { id: 'w1', path: 'sym-dir/leak.txt' }), UNREADABLE, '目录软链接出界');

  // 3. 硬链接（nlink > 1）
  const hardSrc = path.join(a.outside, 'hard-target.txt');
  fs.writeFileSync(hardSrc, 'hardlink content');
  fs.linkSync(hardSrc, path.join(a.work, 'hard.txt'));
  a.writeJob.files = [{ st: 'M', path: 'hard.txt' }];
  assert.equal(await mcp.call('job_file', { id: 'w1', path: 'hard.txt' }), UNREADABLE, '硬链接');

  // 4. 私密路径（全是临时目录里的假文件）
  for (const priv of ['.env', '.env.local', 'sub/.env.prod', 'keys/id_rsa', 'tls/cert.pem', 'tls/priv.key',
    'secrets/db.txt', '.ssh/config', 'credentials/api.json', 'credentials.json', '.claude.json']) {
    put(priv, 'plain fake content\n');
    assert.equal(await mcp.call('job_file', { id: 'w1', path: priv }), UNREADABLE, priv);
  }
  // 重命名来源是私密路径也拒
  put('renamed.txt', 'plain fake content\n', { st: 'R', from: '.env' });
  assert.equal(await mcp.call('job_file', { id: 'w1', path: 'renamed.txt' }), UNREADABLE, '重命名来源为 .env');

  // 5. 含私密字段的文本（样式凭据、节点令牌、boardSecret）
  const fakeNodeTok = 'a1b2c3d4e5f60718'.repeat(4);
  platform.privateDir(path.join(a.conf, 'nodes'));
  platform.privateWrite(path.join(a.conf, 'nodes', 'worker.token'), fakeNodeTok);
  for (const content of [
    'const cfg = { password: "fake-password-987654" };\n',
    'const key = "sk-12345678abcdefghijkl";\n',
    'node token = ' + fakeNodeTok + '\n',
    'marker ' + boardMarker + '\n',
  ]) {
    put('safe.js', content);
    assert.equal(await mcp.call('job_file', { id: 'w1', path: 'safe.js' }), UNREADABLE, content.slice(0, 20));
  }

  // 6. 二进制与图片
  put('bin.dat', Buffer.from([0x41, 0x00, 0x42, 0x43]));
  assert.equal(await mcp.call('job_file', { id: 'w1', path: 'bin.dat' }), UNREADABLE, '含 NUL 二进制');
  put('pic.png', PNG_BYTES);
  assert.equal(await mcp.call('job_file', { id: 'w1', path: 'pic.png' }), UNREADABLE, '图片非文本');

  // 7. 刚好 1 MiB 可读，超过 1 MiB（+1 字节）拒绝
  const exactOneMiB = ('a'.repeat(511) + '\n').repeat(2048);
  assert.equal(Buffer.byteLength(exactOneMiB), 1 << 20);
  put('one-mib.txt', exactOneMiB);
  const ok1m = await mcp.call('job_file', { id: 'w1', path: 'one-mib.txt' });
  assert.notEqual(ok1m, UNREADABLE);
  assert.ok(ok1m.startsWith(FILE_NOTICE + '\n'));
  assert.ok(Buffer.byteLength(ok1m) <= MAX_READ_BYTES);

  put('over-mib.txt', exactOneMiB + 'x');
  assert.equal(await mcp.call('job_file', { id: 'w1', path: 'over-mib.txt' }), UNREADABLE, '超过 1 MiB');
});

test('等批准的单读到打完补丁后的内容，已合入的单读到合入后的内容；本机单与节点单都能读', async t => {
  const home = temp(t), conf = path.join(home, 'control'), root = path.join(home, 'repo'), wt = path.join(home, 'wt');
  fs.mkdirSync(wt);
  gitRepo(root, { 'app.js': 'const v = 1;\n', 'old.js': 'const old = true;\n', 'gone.js': 'bye\n' }, { localAuthor: true, autocrlf: false });
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  const base = git('rev-parse', 'HEAD').toString().trim();

  // 构造补丁（修改 app.js、新增 added.js、重命名 old.js -> moved.js、删除 gone.js）
  fs.writeFileSync(path.join(root, 'app.js'), 'const v = 2; // 补丁后\n');
  fs.writeFileSync(path.join(root, 'added.js'), 'export const added = 1;\n');
  git('mv', 'old.js', 'moved.js');
  git('rm', '-q', 'gone.js');
  git('add', '-A');
  const patchBytes = git('diff', '--cached', '--binary', '-M');
  const tree = git('write-tree').toString().trim();
  const files = [
    { st: 'M', path: 'app.js' },
    { st: 'A', path: 'added.js' },
    { st: 'R', from: 'old.js', path: 'moved.js' },
    { st: 'D', path: 'gone.js' },
  ];
  // 还原工作区为基线 + 事后外部修改，确认等批准单读的是「基线 + 补丁」
  git('reset', '--hard', base);

  const chat = { id: 'chat1', turns: 5, compactions: [] };
  const f = flow({ HOME: home, CONF_DIR: conf, localControl: false }, {
    noTimers: true, offlineExecutors: true, getChat: id => id === chat.id ? chat : null,
  });
  t.after(() => f._t.saveNow());

  const jPatch = {
    id: 'jp1', title: '等批准单', prompt: '改', executor: 'codex', mode: 'write', node: 'vps', status: 'awaiting',
    chat: 'chat1', cwd: root, root, wt, base, sha256: sha256(patchBytes), files, createdAt: 1, log: '', from: 'claude',
  };
  f._t.jobs().push(jPatch);
  fs.writeFileSync(path.join(conf, 'flow', jPatch.id + '.patch'), patchBytes);
  await flowFile.archiveBase(path.join(conf, 'flow', jPatch.id + '.preview'), path.join(root, '.git'), base, tree, files);
  fs.writeFileSync(path.join(root, 'app.js'), 'const v = 999; // 外部未提交改动\n');

  const mcp = bridge(conf, f.handle, { chat: 'chat1' });
  assert.equal(await mcp.call('job_file', { id: 'jp1', path: 'app.js' }), FILE_NOTICE + '\nconst v = 2; // 补丁后\n');
  assert.equal(await mcp.call('job_file', { id: 'jp1', path: 'added.js' }), FILE_NOTICE + '\nexport const added = 1;\n');
  assert.equal(await mcp.call('job_file', { id: 'jp1', path: 'moved.js' }), FILE_NOTICE + '\nconst old = true;\n');
  assert.equal(await mcp.call('job_file', { id: 'jp1', path: 'gone.js' }), DELETED);

  // 已合入的单（带 commit）：合入后真目录再被外部改过，仍读到合入提交里的内容
  fs.writeFileSync(path.join(root, 'app.js'), 'const v = 3; // 合入提交\n');
  git('add', 'app.js');
  git('commit', '-qm', 'merged');
  const mergedCommit = git('rev-parse', 'HEAD').toString().trim();
  fs.writeFileSync(path.join(root, 'app.js'), 'const v = 4; // 合入后工作区\n');

  const jApplied = {
    id: 'ja1', title: '已合入单', prompt: '改', executor: 'codex', mode: 'write', node: 'vps', status: 'applied',
    chat: 'chat1', cwd: root, root, base, commit: mergedCommit, files: [{ st: 'M', path: 'app.js' }], createdAt: 2, log: '', from: 'claude',
  };
  f._t.jobs().push(jApplied);
  assert.equal(await mcp.call('job_file', { id: 'ja1', path: 'app.js' }), FILE_NOTICE + '\nconst v = 3; // 合入提交\n');

  // 已合入的单（未提交 commit，直接读工作目录合入后的内容）
  const jAppliedDisk = { ...jApplied, id: 'ja2', commit: '' };
  f._t.jobs().push(jAppliedDisk);
  assert.equal(await mcp.call('job_file', { id: 'ja2', path: 'app.js' }), FILE_NOTICE + '\nconst v = 4; // 合入后工作区\n');

  // 节点单（worker 节点往返：等批准补丁 + 已合入提交 + 去重）
  const project = { id: 'demo', label: '节点项目', path: root };
  await f.nodes.register({ action: 'add', name: 'worker' });
  const post = (route, body) => f.nodes.handle('worker', '/node/' + route, body);
  await post('hello', {
    v: 1, node: 'worker', platform: 'linux', version: 'fixture', concurrency: 1, fileCheck: true,
    requiresApproval: false, projects: [project], executors: [{ id: 'codex' }],
  });
  const jNode = {
    id: 'jn1', title: '节点单', prompt: '改', executor: 'codex', mode: 'write', node: 'worker', project: 'demo',
    nodeAttempt: 1, status: 'awaiting', chat: 'chat1', cwd: root, root, base, sha256: sha256(patchBytes),
    files, createdAt: 3, log: '', from: 'claude',
  };
  f._t.jobs().push(jNode);
  fs.writeFileSync(path.join(conf, 'flow', jNode.id + '.patch'), patchBytes);
  remember(conf, { id: jNode.id, attempt: 1 }, project, { files, sha256: sha256(patchBytes), base });
  const active = new Map();
  async function nodeRead(args) {
    const pending = mcp.call('job_file', { id: jNode.id, ...args });
    let check;
    for (let n = 0; n < 100 && !check; n++) {
      await tick();
      check = (await post('poll', { v: 1, running: [] })).fileChecks?.[0];
    }
    assert.ok(check, '节点应收到 fileCheck');
    const reply = await fileCheck(conf, { projects: [project] }, check, active, () => false);
    await post('file-check', { id: check.id, ...reply });
    return pending;
  }
  assert.equal(await nodeRead({ path: 'app.js' }), FILE_NOTICE + '\nconst v = 2; // 补丁后\n');
  // 节点单重复整读命中去重
  const dupNode = await nodeRead({ path: 'app.js' });
  assert.match(dupNode, /自第 5 轮读过后没有改动/);
  // 节点单已合入提交
  jNode.status = 'applied';
  jNode.commit = mergedCommit;
  const recPath = recordFile(conf, { id: jNode.id, attempt: 1 });
  const rec = JSON.parse(fs.readFileSync(recPath, 'utf8'));
  rec.commit = mergedCommit;
  fs.writeFileSync(recPath, JSON.stringify(rec));
  assert.equal(await nodeRead({ path: 'app.js' }), FILE_NOTICE + '\nconst v = 3; // 合入提交\n');
  // 节点单上的已删文件不需往返直接说明已删除
  assert.equal(await mcp.call('job_file', { id: jNode.id, path: 'gone.js' }), DELETED);

  // 本机回环版（localControl: true + local-pc 节点）也能读
  const loopConf = path.join(home, 'loop-control');
  platform.privateDir(loopConf);
  platform.privateWrite(path.join(loopConf, 'flow-mcp.token'), 'test-bridge');
  const fLoop = flow({ HOME: home, CONF_DIR: loopConf, localControl: true, edition: 'loop' }, {
    noTimers: true, offlineExecutors: true, getChat: id => id === chat.id ? chat : null,
  });
  t.after(() => fLoop._t.saveNow());
  await fLoop.nodes.register({ action: 'add', name: 'local-pc' });
  const postLoop = (route, body) => fLoop.nodes.handle('local-pc', '/node/' + route, body);
  await postLoop('hello', {
    v: 1, node: 'local-pc', platform: process.platform, version: 'fixture', concurrency: 1, fileCheck: true,
    requiresApproval: true, projects: [project], executors: [{ id: 'codex' }],
  });
  const jLocalNode = {
    id: 'jln1', title: '本机节点单', prompt: '改', executor: 'codex', mode: 'write', node: 'local-pc', project: 'demo',
    nodeAttempt: 1, status: 'awaiting', chat: 'chat1', cwd: root, root, base, sha256: sha256(patchBytes),
    files, createdAt: 4, log: '', from: 'claude',
  };
  fLoop._t.jobs().push(jLocalNode);
  fs.writeFileSync(path.join(loopConf, 'flow', jLocalNode.id + '.patch'), patchBytes);
  remember(loopConf, { id: jLocalNode.id, attempt: 1 }, project, { files, sha256: sha256(patchBytes), base });
  const loopMcp = bridge(loopConf, fLoop.handle, { chat: 'chat1', env: { VPSC_LOCAL_CONTROL: '1' } });
  const loopPending = loopMcp.call('job_file', { id: jLocalNode.id, path: 'app.js' });
  let loopCheck;
  for (let n = 0; n < 100 && !loopCheck; n++) {
    await tick();
    loopCheck = (await postLoop('poll', { v: 1, running: [] })).fileChecks?.[0];
  }
  assert.ok(loopCheck, 'local-pc 节点应收到 fileCheck');
  const loopReply = await fileCheck(loopConf, { projects: [project] }, loopCheck, new Map(), () => false);
  await postLoop('file-check', { id: loopCheck.id, ...loopReply });
  assert.equal(await loopPending, FILE_NOTICE + '\nconst v = 2; // 补丁后\n');
});

test('回法：300/301 行、大纲 + 头 40 行、按行带行号、去重、改 1 字节重读、force、压缩清记录、满 10 轮失效、64 KB 上限与不走 TK2 摘要', async t => {
  const a = setupControl(t);
  const mcp = a.make({ chat: 'chat1' });
  const chat = a.chats.get('chat1');

  // 1. 刚好 300 行（且超过 TK2 的 4 KB / 120 行阈值）：回全文，首行警示，不套 TK2 摘要，不写输出仓
  const rows300 = Array.from({ length: 300 }, (_, i) => `const line${i + 1} = "${'数据'.repeat(8)}";`).join('\n');
  assert.ok(Buffer.byteLength(rows300) > 8000);
  fs.mkdirSync(path.join(a.work, 'src'), { recursive: true });
  fs.writeFileSync(path.join(a.work, 'src/r300.js'), rows300);
  a.writeJob.files = [{ st: 'M', path: 'src/r300.js' }, { st: 'M', path: 'src/r301.js' }, { st: 'M', path: 'src/big.txt' }, { st: 'M', path: 'src/one.js' }];

  const out300 = await mcp.call('job_file', { id: 'w1', path: 'src/r300.js' });
  assert.equal(out300, FILE_NOTICE + '\n' + rows300);
  assert.doesNotMatch(out300, /sourceId=/);
  assert.doesNotMatch(out300, /先看前 40 行/);
  assert.equal(fs.existsSync(path.join(a.conf, 'flow', 'outputs')), false);

  // 2. 301 行：首次给大纲 + 头 40 行
  const rows301 = ['function firstFn() {', '  return 1;', '}', ...Array.from({ length: 297 }, (_, i) => `const x${i + 4} = ${i + 4};`), 'function tailFn() { return 301; }'];
  assert.equal(rows301.length, 301);
  fs.writeFileSync(path.join(a.work, 'src/r301.js'), rows301.join('\n'));
  const preview301 = await mcp.call('job_file', { id: 'w1', path: 'src/r301.js' });
  assert.ok(preview301.startsWith(FILE_NOTICE + '\n'));
  assert.match(preview301, /共 301 行，先看前 40 行/);
  assert.match(preview301, /1-3 function firstFn/);
  assert.match(preview301, /301-301 function tailFn/);
  assert.ok(preview301.includes('const x40 = 40;'));
  assert.doesNotMatch(preview301, /const x41 = 41;/);

  // 3. 按行号取：带行号，不拦也不占整读记录
  const slice = await mcp.call('job_file', { id: 'w1', path: 'src/r301.js', from: 41, lines: 2 });
  assert.equal(slice, `${FILE_NOTICE}\n41: const x41 = 41;\n42: const x42 = 42;`);
  const onlyLines = await mcp.call('job_file', { id: 'w1', path: 'src/r301.js', lines: 2 });
  assert.equal(onlyLines, `${FILE_NOTICE}\n1: function firstFn() {\n2:   return 1;`);
  const onlyFrom = await mcp.call('job_file', { id: 'w1', path: 'src/r301.js', from: 300 });
  assert.equal(onlyFrom, `${FILE_NOTICE}\n300: const x300 = 300;\n301: function tailFn() { return 301; }`);
  await assert.rejects(mcp.call('job_file', { id: 'w1', path: 'src/r301.js', from: -1 }), /正整数/);

  // 4. 第二次整读命中去重（回提示 + 大纲，不再回正文）
  chat.turns = 4;
  const dup = await mcp.call('job_file', { id: 'w1', path: 'src/r300.js' });
  assert.ok(dup.startsWith(FILE_NOTICE + '\n'));
  assert.match(dup, /自第 3 轮读过后没有改动，上文没有就带 force 重读（force: true）/);
  assert.doesNotMatch(dup, /const line200/);

  // 5. 满 10 轮自动失效：第 12 轮仍在有效期内，第 13 轮（3 + 10）自动重读全文
  chat.turns = 3 + HISTORY_TTL_TURNS - 1;
  assert.match(await mcp.call('job_file', { id: 'w1', path: 'src/r300.js' }), /自第 3 轮/);
  chat.turns = 3 + HISTORY_TTL_TURNS;
  assert.equal(await mcp.call('job_file', { id: 'w1', path: 'src/r300.js' }), FILE_NOTICE + '\n' + rows300);
  chat.turns = 3 + HISTORY_TTL_TURNS + 1;
  assert.match(await mcp.call('job_file', { id: 'w1', path: 'src/r300.js' }), new RegExp(`自第 ${3 + HISTORY_TTL_TURNS} 轮`));

  // 6. force: true 强制重读
  assert.equal(await mcp.call('job_file', { id: 'w1', path: 'src/r300.js', force: true }), FILE_NOTICE + '\n' + rows300);

  // 7. 改 1 个字节立刻回新全文
  const changed300 = rows300.replace('line1 =', 'line1=');
  fs.writeFileSync(path.join(a.work, 'src/r300.js'), changed300);
  assert.equal(await mcp.call('job_file', { id: 'w1', path: 'src/r300.js' }), FILE_NOTICE + '\n' + changed300);
  // 再次读命中去重
  assert.match(await mcp.call('job_file', { id: 'w1', path: 'src/r300.js' }), /没有改动/);

  // 8. 对话压缩（经控制面 compact 动作）清掉读记录：同文件再次整读回全文
  const [compactCode] = await a.f.handle('/flow/act', 'POST', new URLSearchParams(),
    () => ({ action: 'compact', chat: 'chat1' }), 'console');
  assert.equal(compactCode, 200);
  assert.equal(await mcp.call('job_file', { id: 'w1', path: 'src/r300.js' }), FILE_NOTICE + '\n' + changed300);

  // 9. 64 KB 上限（含首行警示）与超大单行文件
  const bigMulti = Array.from({ length: 200 }, (_, i) => `row-${i + 1}: ` + '汉🧭'.repeat(80)).join('\n');
  assert.ok(Buffer.byteLength(bigMulti) > MAX_READ_BYTES);
  fs.writeFileSync(path.join(a.work, 'src/big.txt'), bigMulti);
  for (const opts of [{}, { force: true }, { from: 1, lines: 200 }]) {
    const out = await mcp.call('job_file', { id: 'w1', path: 'src/big.txt', ...opts });
    assert.ok(out.startsWith(FILE_NOTICE + '\n'));
    assert.ok(Buffer.byteLength(out) <= MAX_READ_BYTES);
    assert.match(out, /64 KB/);
    assert.doesNotMatch(out, /\uFFFD/);
  }
  const oneLine = 'function bundle() { return "' + '字🧭'.repeat(18000) + '"; }';
  fs.writeFileSync(path.join(a.work, 'src/one.js'), oneLine);
  const oneOut = await mcp.call('job_file', { id: 'w1', path: 'src/one.js' });
  assert.ok(oneOut.startsWith(FILE_NOTICE + '\n'));
  assert.match(oneOut, /单行内容过长/);
  assert.match(oneOut, /1-1 function bundle/);
  assert.ok(Buffer.byteLength(oneOut) < HEAD_BYTES + 4096);
  // 全程未写输出仓
  assert.equal(fs.existsSync(path.join(a.conf, 'flow', 'outputs')), false);
});

test('计数：读、去重、返回字节与节省字节加总精确；按北京时间跨日分开；0600 权限；损坏重建；写失败不报错', async t => {
  // 北京时间 2026-12-15 23:59:30（UTC 15:59:30）与 2026-12-16 00:00:30（UTC 16:00:30）
  const day1 = Date.UTC(2026, 11, 15, 15, 59, 30);
  const day2 = Date.UTC(2026, 11, 15, 16, 0, 30);
  const a = setupControl(t, { startAt: day1 });
  const flowDir = path.join(a.conf, 'flow');
  const statsPath = path.join(flowDir, STATS_FILE);
  const mcp = a.make({ chat: 'chat1' });

  fs.mkdirSync(path.join(a.work, 'src'), { recursive: true });
  const shortCode = 'function hi() {\n  return "hello";\n}\n' + '// 注释行\n'.repeat(20);
  const longCode = ['function start() {}', ...Array.from({ length: 320 }, (_, i) => `const k${i} = "${'字'.repeat(12)}";`)].join('\n');
  fs.writeFileSync(path.join(a.work, 'src/short.js'), shortCode);
  fs.writeFileSync(path.join(a.work, 'src/long.js'), longCode);
  a.writeJob.files = [{ st: 'M', path: 'src/short.js' }, { st: 'M', path: 'src/long.js' }];

  // Day 1：1 次短文件整读（saved=0）+ 1 次重复整读去重 + 1 次长文件大纲读
  const r1 = await mcp.call('job_file', { id: 'w1', path: 'src/short.js' });
  const r2 = await mcp.call('job_file', { id: 'w1', path: 'src/short.js' });
  const r3 = await mcp.call('job_file', { id: 'w1', path: 'src/long.js' });
  const b1 = Buffer.byteLength(r1), b2 = Buffer.byteLength(r2), b3 = Buffer.byteLength(r3);
  const saved2 = Buffer.byteLength(FILE_NOTICE + '\n' + shortCode) - b2;
  const saved3 = Buffer.byteLength(FILE_NOTICE + '\n' + longCode) - b3;
  assert.ok(saved2 > 0 && saved3 > 0);

  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(statsPath).mode & 0o777, 0o600);
  }

  // 跨北京时间午夜到 Day 2：1 次去重读 + 1 次按行读（saved=0）
  a.setClock(day2);
  const r4 = await mcp.call('job_file', { id: 'w1', path: 'src/long.js' });
  const r5 = await mcp.call('job_file', { id: 'w1', path: 'src/long.js', from: 50, lines: 5 });
  const b4 = Buffer.byteLength(r4), b5 = Buffer.byteLength(r5);
  const saved4 = Buffer.byteLength(FILE_NOTICE + '\n' + longCode) - b4;
  assert.ok(saved4 > 0);

  const st = readJobFileStats(flowDir);
  assert.deepEqual(st.days['2026-12-15'], {
    reads: 3, deduped: 1, returnedBytes: b1 + b2 + b3, savedBytes: saved2 + saved3,
  });
  assert.deepEqual(st.days['2026-12-16'], {
    reads: 2, deduped: 1, returnedBytes: b4 + b5, savedBytes: saved4,
  });
  assert.equal(st.reads, 5);
  assert.equal(st.deduped, 2);
  assert.equal(st.returnedBytes, b1 + b2 + b3 + b4 + b5);
  assert.equal(st.savedBytes, saved2 + saved3 + saved4);

  // 文件损坏：读取返回零值不抛错，下次写入自动重建
  fs.writeFileSync(statsPath, '{corrupted json');
  assert.deepEqual(readJobFileStats(flowDir), { reads: 0, deduped: 0, returnedBytes: 0, savedBytes: 0, days: {} });
  const r6 = await mcp.call('job_file', { id: 'w1', path: 'src/short.js', force: true });
  const rebuilt = readJobFileStats(flowDir);
  assert.equal(rebuilt.reads, 1);
  assert.equal(rebuilt.deduped, 0);
  assert.equal(rebuilt.returnedBytes, Buffer.byteLength(r6));
  assert.equal(rebuilt.savedBytes, 0);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(statsPath).mode & 0o777, 0o600);
  }

  // 写失败不让工具报错：用目录占住计数文件路径，job_file 依然正常返回文件内容
  fs.rmSync(statsPath, { force: true });
  fs.mkdirSync(statsPath);
  const r7 = await mcp.call('job_file', { id: 'w1', path: 'src/short.js', force: true });
  assert.equal(r7, FILE_NOTICE + '\n' + shortCode);
  assert.equal(recordJobFileStat(flowDir, { returnedBytes: 10 }), false);
  assert.deepEqual(readJobFileStats(flowDir), { reads: 0, deduped: 0, returnedBytes: 0, savedBytes: 0, days: {} });
});

test('部署清单：tools/deploy.js 的 FILES 含 flow-outline.js 和 flow-job-file.js，相对 require 自查通过', () => {
  const root = path.resolve(__dirname, '../..');
  const deploySrc = fs.readFileSync(path.join(root, 'tools/deploy.js'), 'utf8');
  const match = deploySrc.match(/const FILES = \[([^\]]*)\]/);
  assert.ok(match);
  const files = [...match[1].matchAll(/'([^']+)'/g)].map(m => m[1]);
  for (const name of ['flow-outline.js', 'flow-job-file.js']) {
    assert.ok(files.includes(name), 'deploy FILES 缺少 ' + name);
    const full = path.join(root, 'remote', name);
    assert.ok(fs.existsSync(full), '文件不存在: ' + name);
    const src = fs.readFileSync(full, 'utf8');
    for (const m of src.matchAll(/require\(\s*['"]\.\/([^'"]+)['"]\s*\)/g)) {
      const dep = m[1].endsWith('.js') || m[1].endsWith('.json') ? m[1] : m[1] + '.js';
      assert.ok(files.includes(dep), `${name} 引用了 ./${dep}，但不在 deploy FILES 里`);
    }
  }
});

test('严格档：硬链接和经链接目录到达的文件不读；不带严格档（窗口预览）照旧；节点不回严格标记按读不到算', async t => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jf-strict-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const work = path.join(dir, 'work');
  fs.mkdirSync(path.join(work, 'real'), { recursive: true });
  fs.writeFileSync(path.join(work, 'plain.txt'), 'plain\n');
  fs.writeFileSync(path.join(work, 'real', 'inner.txt'), 'inner\n');
  fs.writeFileSync(path.join(dir, 'outside.txt'), 'outside\n');
  fs.linkSync(path.join(dir, 'outside.txt'), path.join(work, 'hard.txt'));
  fs.symlinkSync(path.join(work, 'real'), path.join(work, 'alias'), process.platform === 'win32' ? 'junction' : 'dir');
  const files = ['plain.txt', 'hard.txt', 'alias/inner.txt'].map(p => ({ st: 'M', path: p }));
  const job = { id: 's1', status: 'running', mode: 'write', node: 'worker', files, wt: work };
  const nodeRead = (name, strict) => {
    const req = flowFile.request(job, name);
    if (strict) req.strict = true;
    return flowFile.read(req, { work });
  };

  // 节点这头：严格档只放普通文件，并回标记
  const plain = await nodeRead('plain.txt', true);
  assert.equal(plain.text, 'plain\n');
  assert.equal(plain.strict, true);
  await assert.rejects(nodeRead('hard.txt', true), e => e.status === 404, '硬链接');
  await assert.rejects(nodeRead('alias/inner.txt', true), e => e.status === 404, '经链接目录');
  // 窗口预览不带严格档，行为不变，也不带标记
  assert.equal((await nodeRead('hard.txt', false)).text, 'outside\n');
  assert.equal((await nodeRead('alias/inner.txt', false)).text, 'inner\n');
  assert.equal((await nodeRead('plain.txt', false)).strict, undefined);

  // 控制面这头：把严格标记发给节点；节点没回标记（旧版）就不给
  const sent = [];
  let echo = true;
  const { previewFile } = flowFile.service({
    dir, isRemote: () => true, localControl: false, previewSensitive: () => () => false,
    nodes: () => ({ file: async (j, fields) => {
      sent.push(fields);
      const reply = await nodeRead(fields.path, fields.strict === true);
      if (!echo) delete reply.strict;
      return reply;
    } }),
  });
  assert.equal((await previewFile(job, 'plain.txt', undefined, undefined, true)).text, 'plain\n');
  assert.equal(sent.at(-1).strict, true);
  await assert.rejects(previewFile(job, 'hard.txt', undefined, undefined, true), e => e.status === 404);
  echo = false;
  await assert.rejects(previewFile(job, 'plain.txt', undefined, undefined, true), e => e.status === 409 && /节点版本太旧/.test(e.message));
  // 窗口预览这条路不发标记，也不要求回标记
  assert.equal((await previewFile(job, 'hard.txt')).text, 'outside\n');
  assert.equal('strict' in sent.at(-1), false);
});

test('私密文件名补漏：*.env、.pgpass、.htpasswd、.netrc、.npmrc、secrets.yaml 一律不在可读范围；名字相近的普通文件不误拦', () => {
  const scope = p => fileScope({ id: 'w', chat: 'c', mode: 'write', files: [{ st: 'M', path: p }] }, p, 'c').ok;
  for (const p of ['prod.env', 'deploy/staging.env', '.pgpass', 'conf/.htpasswd', '.netrc', '.npmrc', 'pkg/.pypirc',
    'secrets.yaml', 'k8s/secret.yml', 'config/secrets.json', 'SECRETS.TOML', 'backup/id_ed25519'])
    assert.equal(scope(p), false, p);
  for (const p of ['src/env.js', 'docs/environment.md', 'src/process.env.js', 'src/secrets-scan.js', 'docs/secret-santa.md', 'src/npmrc.js'])
    assert.equal(scope(p), true, p);
});
