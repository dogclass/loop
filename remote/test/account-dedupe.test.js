'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { adapters, duplicates, processUsing, accountPids, ancestry, stopPids, service, TRASH_AGE } = require('../account-dedupe.js');
const { testWindow } = require('./fixtures/window.js');
const makeAi = require('../ai.js');
const makeFlow = require('../flow.js');
const makeChat = require('../flow-chat.js');

const jwt = (claims) => 'a.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.b';
const codex = (workspace, user = 'fixture-user', key) => ({
  OPENAI_API_KEY: key,
  tokens: { access_token: 'fixture-codex-token', id_token: jwt({
    email: 'fixture@example.invalid', sub: user, 'https://api.openai.com/auth': { chatgpt_account_id: workspace, chatgpt_user_id: user },
  }) },
});
const agy = (email, token = { access_token: 'fixture-agy-token' }) => ({ id_token_email: email, token });
const claude = (id, accessToken = 'fixture-claude-token') => [{
  oauthAccount: { accountUuid: id, emailAddress: 'fixture@example.invalid' },
}, { claudeAiOauth: { accessToken } }];

for (const [tool, data, other, offline] of [
  ['codex', [codex('fixture-workspace')], [codex('other-workspace')], [{ tokens: { id_token: codex('fixture-workspace').tokens.id_token } }]],
  ['agy', [agy('fixture@example.invalid')], [agy('other@example.invalid')], [agy('fixture@example.invalid', null)]],
  ['claude', claude('fixture-uuid'), claude('other-uuid'), claude('fixture-uuid', null)],
]) test(tool + ' 按身份判重，保留当前、default 或最早添加；不同身份和未登录不参与', () => {
  const row = (slot, added, input = data) => ({ slot, added, identity: adapters[tool].identity(...input) });
  const rows = [row('old', 1), row('new', 3), row('default', 5), row('other', 0, other), row('offline', 0, offline)];
  assert.deepEqual({ ...duplicates(rows, 'new') }, { default: 'new', old: 'new' });
  assert.deepEqual({ ...duplicates(rows, 'other') }, { new: 'default', old: 'default' });
  assert.deepEqual({ ...duplicates(rows.filter((r) => r.slot !== 'default'), 'other') }, { new: 'old' });
});

test('Codex 工作区、用户、sub、邮箱和 API Key 的身份规则', () => {
  const identity = adapters.codex.identity;
  const payload = (claims) => ({ tokens: { access_token: 'fixture', id_token: jwt(claims) } });
  const auth = 'https://api.openai.com/auth';
  assert.notEqual(identity(codex('work')), identity(codex('personal')));
  assert.notEqual(identity(codex('work', 'u1')), identity(codex('work', 'u2')));
  assert.equal(identity(payload({ [auth]: { chatgpt_account_id: 'work' }, sub: 'u1' })), identity(codex('work', 'u1')));
  assert.notEqual(identity(payload({ sub: 'u1' })), identity(payload({ sub: 'u2' })));
  assert.equal(identity(payload({ email: ' A@EXAMPLE.INVALID ' })), identity(payload({ email: 'a@example.invalid' })));
  const byKey = identity({ OPENAI_API_KEY: 'fixture-key' });
  assert.match(byKey, /^key:[a-f0-9]{16}$/);
  assert.equal(identity({ OPENAI_API_KEY: 'fixture-key' }), byKey);
  assert.notEqual(identity({ OPENAI_API_KEY: 'other-key' }), byKey);
  assert.equal(adapters.claude.identity(...claude(null)), 'email:fixture@example.invalid');
});

function setup(t, { log = () => {}, beat = () => {}, clearClaudeQuota, usage } = {}) {
  const HOME = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-dedupe-')));
  t.after(() => fs.rmSync(HOME, { recursive: true, force: true }));
  const CONF_DIR = path.join(HOME, '.config/vpsc'), trash = path.join(CONF_DIR, 'trash/accounts');
  const put = (rel, value) => {
    const name = path.join(HOME, rel);
    fs.mkdirSync(path.dirname(name), { recursive: true });
    fs.writeFileSync(name, JSON.stringify(value));
    return name;
  };
  const sign = testWindow(CONF_DIR);
  const slotPaths = (slot) => {
    const dir = path.join(HOME, slot === 'default' ? '.claude' : '.claude-' + slot);
    return { dir, json: [path.join(dir, '.claude.json')], cred: path.join(dir, '.credentials.json') };
  };
  const listSlotNames = () => ['default', ...fs.readdirSync(HOME).filter((n) => n.startsWith('.claude-') && n !== '.claude-test').map((n) => n.slice(8))];
  const NAME_RE = /^[A-Za-z0-9_-]{1,40}$/;
  const listClaude = async () => listSlotNames().map((slot) => ({ slot, loggedIn: fs.existsSync(slotPaths(slot).cred) }));
  const flow = makeFlow({ HOME, CONF_DIR, getAi: () => ai, listClaude, usage }, { noTimers: true });
  const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
  const chat = makeChat({ HOME, CONF_DIR, NAME_RE, accounts: flow.accounts, bin: 'fixture-claude', spawn: () => child });
  const ai = makeAi({ HOME, CONF_DIR, NAME_RE, listSlotNames, slotPaths, busyChat: chat.accountInUse, flow, log, beat, clearClaudeQuota });
  const request = (p, M, body, source = 'client') => flow.handle(p, M, new URLSearchParams(), () => body, source);
  const act = (id, fields) => ({ action: 'account-remove', id, ...fields });
  const remove = (id, fields) => request('/flow/window-action', 'POST', sign(act(id, fields)));
  const preview = async (tool) => (await ai.handle('/ai/duplicates', 'GET', new URLSearchParams({ tool })))[1];
  return { HOME, CONF_DIR, trash, put, flow, chat, child, ai, sign, request, act, remove, preview };
}

test('窗口签名绑定实际槽位，阻止无签名和 MCP；移除后目录和列表更新，响应与日志不含身份或 token', async (t) => {
  const logs = [];
  const { HOME, trash, put, ai, sign, request, act, remove, preview } = setup(t, { log: (s) => logs.push(s) });
  const main = put('.codex/auth.json', codex('fixture-workspace'));
  const copy = put('.codex-project4/auth.json', codex('fixture-workspace'));
  put('.codex-other/auth.json', codex('other-workspace'));
  const before = await preview('codex');
  assert.deepEqual(before.accounts.find((a) => a.slot === 'project4'), { slot: 'project4', duplicateOf: 'default', removable: true });
  for (const source of ['console', 'client', 'mcp', 'chat', 'terminal']) {
    assert.equal((await request('/ai/account-remove', 'POST', act('codex:project4'), source))[0], 403);
    assert.equal((await request('/flow/window-action', 'POST', act('codex:project4'), source))[0], 403);
  }
  assert.equal((await request('/flow/window-action', 'POST', sign(act('codex:project4')), 'mcp'))[0], 403);
  assert.equal((await request('/flow/window-action', 'POST', { ...sign(act('codex:project4')), id: 'codex:other' }))[0], 403);
  assert.equal((await request('/flow/window-action', 'POST', { ...sign(act('codex:project4', { duplicateOf: 'default' })), duplicateOf: null }))[0], 403);
  assert.equal((await remove('codex:other', { duplicateOf: 'default' }))[0], 409);
  const removed = await remove('codex:project4', { duplicateOf: 'default' });
  assert.equal(removed[0], 200);
  assert.equal(fs.existsSync(path.dirname(copy)), false);
  const [dir] = fs.readdirSync(trash);
  assert.match(dir, /^codex-project4-\d{13}$/);
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(trash, dir)).mode & 0o777, 0o700);
  assert.deepEqual(fs.readFileSync(path.join(trash, dir, 'auth.json')), fs.readFileSync(main));
  assert.deepEqual((await ai.list('codex')).accounts.map((a) => a.slot), ['default', 'other']);
  assert.equal((await preview('codex')).accounts.some((a) => a.slot === 'project4'), false);
  assert.deepEqual(logs, ['移除 codex:project4（与 default 重复）']);
  assert.doesNotMatch(JSON.stringify([before, removed, logs]), /fixture|@example|workspace|token|id_token/);
  assert.ok(fs.existsSync(path.join(HOME, '.codex-other')));
});

test('保护 default、当前槽位、排队和运行单、进行中的 Claude 对话及保留槽位', async (t) => {
  const { put, ai, flow, chat, child, remove, preview } = setup(t);
  put('.codex-current/auth.json', {});
  put('.codex-active/auth.json', {});
  put('.agy-homes/work/.gemini/fixture', {});
  const [cfg, cred] = claude('fixture-uuid');
  put('.claude/.claude.json', cfg);
  put('.claude/.credentials.json', cred);
  put('.claude-active/.claude.json', cfg);
  put('.claude-active/.credentials.json', cred);
  put('.claude-test/.claude.json', {});
  await ai.handle('/ai/current', 'POST', new URLSearchParams(), () => ({ tool: 'codex', slot: 'current' }));
  for (const id of ['claude:default', 'codex:default', 'agy:default', 'codex:current']) assert.equal((await remove(id))[0], 409);
  for (const [idx, status] of ['queued', 'preparing', 'running', 'verifying'].entries()) {
    flow._t.jobs().push({ id: 'job-' + idx, executor: 'codex', status, [idx ? 'useAcc' : 'account']: 'active' });
    const r = await remove('codex:active');
    assert.equal(r[0], 409);
    assert.match(r[1].error, new RegExp('job-' + idx));
    flow._t.jobs().pop();
  }
  assert.equal((await preview('claude')).accounts.find((a) => a.slot === 'active').duplicateOf, 'default');
  const [status, conversation] = await chat.handle('/flow/chat', 'POST', new URLSearchParams(),
    () => ({ action: 'send', slot: 'active', text: 'fixture' }));
  assert.equal(status, 200);
  assert.equal(chat.accountInUse('active'), '对话 ' + conversation.id);
  const r = await remove('claude:active');
  assert.equal(r[0], 409);
  assert.ok(r[1].error.includes(conversation.id));
  child.emit('exit', 0);
  await new Promise(setImmediate);
  assert.equal((await remove('claude:active', { duplicateOf: 'default' }))[0], 200);
  assert.equal((await remove('claude:test'))[0], 409);
  assert.equal((await remove('codex:../current'))[0], 400);
  assert.equal((await preview('claude')).accounts.some((a) => a.slot === 'test'), false);
});

test('只清被移除槽位的额度缓存、冷却、过期标记，挑号等待额度期间移除并重建也不能使用旧查询', async (t) => {
  const cleared = [];
  let quotaStarted, quotaReady;
  const querying = new Promise((resolve) => { quotaStarted = resolve; });
  const waiting = new Promise((resolve) => { quotaReady = resolve; });
  const { ai, flow, put, remove, CONF_DIR } = setup(t, {
    clearClaudeQuota: (slot) => cleared.push(slot),
    usage: async () => { quotaStarted(); return waiting; },
  });
  put('.codex-old/auth.json', {});
  put('.codex-other/auth.json', {});
  const until = Date.now() + 60e3;
  for (const slot of ['old', 'other']) {
    await ai.quota('codex', slot);
    assert.equal((await ai.quota('codex', slot)).cached, true);
    flow._t.coolSet('codex:' + slot, until, 'fixture');
    flow.markAuth('codex', slot, '401');
  }
  assert.equal((await remove('codex:old'))[0], 200);
  put('.codex-old/auth.json', {});
  assert.equal((await ai.quota('codex', 'old')).cached, undefined);
  assert.equal((await ai.quota('codex', 'other')).cached, true);
  const config = JSON.parse(fs.readFileSync(path.join(CONF_DIR, 'flow/config.json')));
  assert.deepEqual(Object.keys(config.auth), ['codex:other']);
  const cool = JSON.parse(fs.readFileSync(path.join(CONF_DIR, 'flow/cooldown.json')));
  assert.deepEqual(Object.keys(cool), ['codex:other']);

  put('.claude-old/.credentials.json', claude('fixture-uuid')[1]);
  const picking = flow.accounts.select({ executor: 'claude', account: 'old' }, { claim: true });
  await querying;
  assert.equal((await remove('claude:old'))[0], 200);
  put('.claude-old/.credentials.json', claude('other-uuid')[1]);
  quotaReady({ at: Date.now(), data: {} });
  await assert.rejects(picking, /账号已移除/);
  assert.deepEqual(cleared, ['old']);
});

test('反重力移除只搬走链接，启动清扫只删除严格超过 30 天的回收站目录', { skip: process.platform === 'win32' }, async (t) => { // Windows 建符号链接要管理员权限；账号只在 VPS 上
  const beats = [];
  const { HOME, trash, put, remove, ai } = setup(t, { beat: (...args) => beats.push(args) });
  const real = put('.gemini/keep.json', { keep: true });
  put('.gemini/antigravity-cli/antigravity-oauth-token', agy('fixture@example.invalid'));
  const copied = put('.agy-homes/copy/.gemini/antigravity-cli/antigravity-oauth-token', agy('fixture@example.invalid'));
  const home = path.dirname(path.dirname(path.dirname(copied)));
  fs.symlinkSync(real, path.join(home, 'linked'));
  assert.equal((await remove('agy:copy', { duplicateOf: 'default' }))[0], 200);
  const [moved] = fs.readdirSync(trash);
  assert.equal(fs.readlinkSync(path.join(trash, moved, 'linked')), real);
  const now = 1800000000000;
  const stale = 'agy-copy-' + (now - TRASH_AGE - 1);
  fs.renameSync(path.join(trash, moved), path.join(trash, stale));
  const keep = [
    'codex-name-with-hyphen-' + (now - TRASH_AGE),
    'claude-new-' + now,
    'agy-default-' + (now - TRASH_AGE - 1),
    'foreign-copy-' + (now - TRASH_AGE - 1),
    'codex-bad.name-' + (now - TRASH_AGE - 1),
    'codex-short-123',
  ];
  for (const name of keep) fs.mkdirSync(path.join(trash, name));
  const link = 'claude-link-' + (now - TRASH_AGE - 1), file = 'claude-file-' + (now - TRASH_AGE - 1);
  fs.symlinkSync(path.join(HOME, '.gemini'), path.join(trash, link));
  fs.writeFileSync(path.join(trash, file), 'keep');
  await ai.cleanAccountTrash(now);
  assert.deepEqual(fs.readdirSync(trash).sort(), [...keep, link, file].sort());
  assert.deepEqual(JSON.parse(fs.readFileSync(real)), { keep: true });
  assert.equal(beats[0][1], true);
});

test('拒绝通过符号链接移除账号或清扫回收站', { skip: process.platform === 'win32' }, async (t) => {
  const { HOME, trash, put, ai, remove } = setup(t);
  const dir = path.dirname(put('other/account/keep', {}));
  fs.symlinkSync(path.join(HOME, 'other'), path.join(HOME, '.agy-homes'));
  assert.equal((await remove('agy:account'))[0], 409);
  fs.symlinkSync(dir, path.dirname(trash));
  fs.mkdirSync(path.join(dir, 'accounts', 'agy-copy-1700000000000'), { recursive: true });
  await ai.cleanAccountTrash(1800000000000);
  assert.ok(fs.existsSync(path.join(dir, 'accounts', 'agy-copy-1700000000000')));
  assert.equal((await remove('agy:default'))[0], 409);
});

test('还有进程把账号目录当主目录用时能认出来（没关的登录终端）', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-proc-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = (pid, vars) => { fs.mkdirSync(path.join(root, pid)); fs.writeFileSync(path.join(root, pid, 'environ'), vars.join('\0') + '\0'); };
  env('12', ['HOME=/home/dev', 'CODEX_HOME=/home/dev/.codex-project40']);
  fs.mkdirSync(path.join(root, 'self'));
  assert.equal(processUsing('/home/dev/.codex-project4', root), '');
  env('34', ['PATH=/usr/bin', 'CODEX_HOME=/home/dev/.codex-project4']);
  assert.equal(processUsing('/home/dev/.codex-project4', root), '34');
  assert.equal(processUsing('/x', path.join(root, '不存在')), '');
});

// 假 /proc：environ + exe 链接 + stat（父进程号）
function fakeProc(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-reap-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const proc = (pid, { env = [], exe, ppid = 1 } = {}) => {
    const d = path.join(root, String(pid));
    fs.mkdirSync(d);
    fs.writeFileSync(path.join(d, 'environ'), env.join('\0') + '\0');
    fs.writeFileSync(path.join(d, 'stat'), `${pid} (co de) S ${ppid} 0 0`);
    if (exe) fs.writeFileSync(path.join(d, 'exe-target'), exe);
  };
  return { root, proc };
}

test('认出挂着账号的进程：CODEX_HOME 指着账号目录或程序在账号目录里；PWD、相邻目录、自己这条链都不算', (t) => {
  const { root, proc } = fakeProc(t);
  const dir = '/home/dev/.codex-project4';
  proc(10, { env: ['CODEX_HOME=' + dir] });                       // 登录终端里接着开的 codex
  proc(11, { env: ['CODEX_HOME=' + dir + '/sub'] });
  proc(12, { env: ['CODEX_HOME=/home/dev/.codex-project40'] });   // 相邻目录
  proc(13, { env: ['PWD=' + dir, 'HOME=/home/dev'] });            // 只是停在那个目录的命令行
  proc(14, { env: ['CODEX_HOME=' + dir], ppid: 1 });
  assert.deepEqual(accountPids('codex', dir, root).sort(), [10, 11, 14]);
  assert.deepEqual(accountPids('codex', dir, root, new Set([14])).sort(), [10, 11]);
  assert.deepEqual(accountPids('agy', '/home/dev/.agy-homes/w', root), []);
  assert.deepEqual(accountPids('codex', dir, path.join(root, '不存在')), []);
  // 自己和祖先：stat 第 4 列是父进程号
  proc(20, { ppid: 1 }); proc(21, { ppid: 20 }); proc(22, { ppid: 21 });
  assert.deepEqual([...ancestry(root, 22)].sort(), [20, 21, 22]);
});

test('default 号的常驻进程没有 CODEX_HOME，按程序路径认', (t) => {
  const { root, proc } = fakeProc(t);
  const dir = '/home/dev/.codex';
  proc(30, { env: ['HOME=/home/dev'], exe: dir + '/packages/app-server-daemon/bin/codex' });
  proc(31, { env: ['HOME=/home/dev'], exe: '/home/dev/vps-console/codex/bin/codex' });
  proc(32, { env: ['HOME=/home/dev'], exe: '/home/dev/.codex-project4/packages/bin/codex' });
  // /proc/<pid>/exe 是链接，Windows 建链接要管理员：用假文件代替读链接
  const readlink = (p) => fs.readFileSync(path.join(path.dirname(p), 'exe-target'), 'utf8');
  assert.deepEqual(accountPids('codex', dir, root, new Set(), readlink), [30]);
});

test('先 TERM，等不走的再 KILL；已退出的不报错', async () => {
  const live = new Set([1, 2, 3]), sent = [];
  const kill = (pid, sig) => {
    if (!live.has(pid)) throw Object.assign(Error('无此进程'), { code: 'ESRCH' });
    if (sig === 0) return true;
    sent.push(pid + ':' + sig);
    if (sig === 'SIGKILL' || pid !== 3) live.delete(pid);   // 3 号不理 TERM
    return true;
  };
  const r = await stopPids([1, 2, 3, 4], kill);
  assert.deepEqual(r, { stopped: 4, forced: 1 });
  assert.deepEqual(sent, ['1:SIGTERM', '2:SIGTERM', '3:SIGTERM', '3:SIGKILL']);
});

test('登录后清理：工作流单在用时一个都不动；主目录型的号绝不清；移除前先自动清掉残留', async (t) => {
  const { root, proc } = fakeProc(t);
  const HOME = '/home/dev', killed = [], logs = [];
  let using = '';
  const live = new Set();
  const svc = service({
    HOME, CONF_DIR: '/x', NAME_RE: /^[A-Za-z0-9_-]{1,40}$/, log: (s) => logs.push(s), beat() {},
    names: () => ['default', 'project4'], current: () => 'default', clear() {},
    homeOf: (tool, slot) => tool === 'agy' && slot === 'default' ? HOME : path.posix.join(HOME, '.codex-' + slot), // 假 /proc 里是 Linux 路径
    busy: () => using, procRoot: root,
    kill: (pid, sig) => { if (!live.has(pid)) throw Object.assign(Error(), { code: 'ESRCH' }); if (sig) { killed.push(pid); live.delete(pid); } },
  });
  proc(40, { env: ['CODEX_HOME=/home/dev/.codex-project4'] }); live.add(40);
  proc(41, { env: ['HOME=/home/dev'] }); live.add(41);
  using = '工作流单 j1';
  assert.match((await svc.reap({ tool: 'codex', slot: 'project4' })).busy, /j1/);
  assert.deepEqual(killed, []);
  using = '';
  assert.deepEqual(await svc.reap({ tool: 'codex', slot: 'project4' }), { stopped: 1, forced: 0 });
  assert.deepEqual(killed, [40]);
  assert.match(logs[0], /codex:project4.*1 个进程/);
  assert.match((await svc.reap({ tool: 'agy', slot: 'default' })).skipped, /主目录/);
  assert.deepEqual(killed, [40]);
  await assert.rejects(svc.reap({ tool: 'claude', slot: 'project4' }), { status: 400 });
  await assert.rejects(svc.reap({ tool: 'codex', slot: '../x' }), { status: 400 });
  await assert.rejects(svc.reap({ tool: 'codex', slot: 'nope' }), { status: 409 });
});
