'use strict';
// 2e ③ I4：右栏文本产物就地微调（验收标准 docs/acceptance/loop-2e-edit-needs.md）
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const F = require('../flow-file.js');
const platform = require('../platform/index.js');
const { gitRepo } = require('./helpers/git-fixture.js');

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
function dirOf(t, base = os.tmpdir()) {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(base, 'vpsc-edit-')));
  t.after(() => fs.rmSync(d, { recursive: true, force: true, maxRetries: 5 }));
  return d;
}
const entry = (p, st = 'M') => ({ path: p, st });
const leftovers = (d) => fs.readdirSync(d).filter((n) => n.includes('.vpsc-edit-'));

test('写入：正常改写、回执带指纹和行数；内容没变不动文件', async (t) => {
  const root = dirOf(t), file = path.join(root, 'notes.md');
  fs.writeFileSync(file, '# 标题\n第一行\n第二行\n', { mode: 0o640 });
  const old = fs.readFileSync(file);
  const r = await F.writeText(root, { path: 'notes.md', entry: entry('notes.md') }, { text: '# 标题\n第一行改了\n第二行\n新加一行\n', sha: sha(old) });
  assert.equal(fs.readFileSync(file, 'utf8'), '# 标题\n第一行改了\n第二行\n新加一行\n');
  assert.equal(r.sha256, sha(fs.readFileSync(file)));
  assert.equal(r.before, sha(old));
  assert.deepEqual([r.add, r.del], [2, 1]);
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o640, '保留原权限');
  assert.deepEqual(leftovers(root), []);
  const mtime = fs.statSync(file).mtimeMs;
  const same = await F.writeText(root, { path: 'notes.md', entry: entry('notes.md') }, { text: '# 标题\n第一行改了\n第二行\n新加一行\n', sha: r.sha256 });
  assert.equal(same.same, true);
  assert.equal(fs.statSync(file).mtimeMs, mtime);
});

test('写入：版本号对不上 409 不覆盖', async (t) => {
  const root = dirOf(t), file = path.join(root, 'a.txt');
  fs.writeFileSync(file, '原文\n');
  await assert.rejects(F.writeText(root, { path: 'a.txt', entry: entry('a.txt') }, { text: '我的\n', sha: sha('打开时的旧版\n') }),
    (e) => e.status === 409 && /变了/.test(e.message));
  assert.equal(fs.readFileSync(file, 'utf8'), '原文\n');
});

test('写入：后缀、不在本单、已删、路径越界、JSON 不合法、含私密字段一律拒', async (t) => {
  const root = dirOf(t);
  for (const n of ['a.js', 'a.md', 'b.md', 'c.json']) fs.writeFileSync(path.join(root, n), n.endsWith('.json') ? '{"a":1}\n' : 'x\n');
  const s = sha('x\n');
  const call = (p, opts, e = entry(p)) => F.writeText(root, { path: p, entry: e }, { text: 'y\n', sha: s, ...opts });
  await assert.rejects(call('a.js'), (e) => e.status === 400 && /不能在这里改/.test(e.message));
  await assert.rejects(call('a.md', {}, null), (e) => e.status === 404, '不在本单改动里');
  await assert.rejects(call('a.md', {}, entry('other.md')), (e) => e.status === 404);
  await assert.rejects(call('a.md', {}, entry('a.md', 'D')), (e) => e.status === 404, '已删');
  await assert.rejects(call('../a.md', {}, entry('../a.md')), (e) => e.status === 400);
  await assert.rejects(call('C:/x.md', {}, entry('C:/x.md')), (e) => e.status === 400);
  await assert.rejects(F.writeText(root, { path: 'c.json', entry: entry('c.json') }, { text: '{"a":', sha: sha('{"a":1}\n') }), (e) => e.status === 400 && /JSON/.test(e.message));
  await F.writeText(root, { path: 'c.json', entry: entry('c.json') }, { text: '{"a":2}\n', sha: sha('{"a":1}\n') });
  await assert.rejects(call('b.md', { text: '密码 hunter2-SECRET\n', sensitive: (x) => /SECRET/.test(x) }), (e) => e.status === 403);
  await assert.rejects(call('b.md', { text: 'a\0b' }), (e) => e.status === 400);
  await assert.rejects(call('b.md', { text: 'x'.repeat((1 << 20) + 1) }), (e) => e.status === 413);
  assert.equal(fs.readFileSync(path.join(root, 'b.md'), 'utf8'), 'x\n');
});

test('写入：链出项目的目录不改；文件符号链接不改', async (t) => {
  const root = dirOf(t), outside = dirOf(t);
  fs.writeFileSync(path.join(outside, 'o.md'), 'x\n');
  fs.writeFileSync(path.join(root, 'real.md'), 'x\n');
  const call = (p) => F.writeText(root, { path: p, entry: entry(p) }, { text: 'y\n', sha: sha('x\n') });
  // 目录联接 Windows 不用管理员也能建；Linux 上就是目录符号链接
  fs.symlinkSync(outside, path.join(root, 'out'), 'junction');
  await assert.rejects(call('out/o.md'), (e) => e.status === 403);
  assert.equal(fs.readFileSync(path.join(outside, 'o.md'), 'utf8'), 'x\n');
  // 文件符号链接：Windows 没开发者模式建不了，建不了就没有这种文件，照样只验能建的平台
  let link = true;
  try { fs.symlinkSync(path.join(root, 'real.md'), path.join(root, 'in.md')); }
  catch (e) { if (process.platform !== 'win32' || e.code !== 'EPERM') throw e; link = false; }
  if (link) await assert.rejects(call('in.md'), (e) => e.status === 403);
  assert.equal(fs.readFileSync(path.join(root, 'real.md'), 'utf8'), 'x\n');
});

test('写入：换上新文件失败时原文件完好、临时文件清掉', async (t) => {
  const root = dirOf(t), file = path.join(root, 'a.md');
  fs.writeFileSync(file, '原文\n');
  const real = platform.rename;
  platform.rename = () => { const e = Error('磁盘满'); e.code = 'ENOSPC'; throw e; };
  t.after(() => { platform.rename = real; });
  await assert.rejects(F.writeText(root, { path: 'a.md', entry: entry('a.md') }, { text: '新\n', sha: sha('原文\n') }),
    (e) => e.status === 500 && /原文件没动/.test(e.message));
  assert.equal(fs.readFileSync(file, 'utf8'), '原文\n');
  assert.deepEqual(leftovers(root), []);
});

test('写入：原文件是 CRLF / 带 BOM 的照原样写回', async (t) => {
  const root = dirOf(t), file = path.join(root, 'a.srt');
  const old = Buffer.from('\uFEFF1\r\n00:00:01,000 --> 00:00:02,000\r\n你好\r\n', 'utf8');
  fs.writeFileSync(file, old);
  await F.writeText(root, { path: 'a.srt', entry: entry('a.srt') }, { text: '1\n00:00:01,000 --> 00:00:02,000\n您好\n', sha: sha(old) });
  assert.equal(fs.readFileSync(file, 'utf8'), '\uFEFF1\r\n00:00:01,000 --> 00:00:02,000\r\n您好\r\n');
});

// ---- 接口：窗口才能改；只认已合并、没撤销的单；记 edits 和日志；之后预览读现状 ----
function apiRig(t) {
  const flow = require('../flow');
  const home = dirOf(t), root = path.join(home, 'repo');
  gitRepo(root, { 'notes.md': '# 笔记\n原来\n', 'a.js': 'x\n', 'gone.md': 'g\n' }, { localAuthor: true, autocrlf: false });
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
  fs.writeFileSync(path.join(root, 'notes.md'), '# 笔记\n本单写的\n');
  fs.writeFileSync(path.join(root, 'a.js'), 'y\n');
  git('commit', '-qam', '本单');
  const api = flow({ HOME: home, CONF_DIR: path.join(home, 'conf') }, { noTimers: true });
  const j = { id: 'edit1', title: '写笔记', mode: 'write', status: 'applied', executor: 'codex', root, cwd: root, prompt: 'p',
    files: [{ path: 'notes.md', st: 'M', add: 1, del: 1 }, { path: 'a.js', st: 'M', add: 1, del: 1 }, { path: 'gone.md', st: 'M', add: 1, del: 1 }],
    applied: true, appliedAt: Date.now(), commit: git('rev-parse', 'HEAD'), log: '', created: Date.now() };
  api._t.jobs().push(j);
  const q = (o) => new URLSearchParams(o);
  const edit = (body, source = 'console') => api.handle('/flow/file-edit', 'POST', q({}), () => body, source);
  const file = (o) => api.handle('/flow/file', 'GET', q({ id: j.id, ...o }), () => ({}), 'console');
  const detail = () => api.handle('/flow/job', 'GET', q({ id: j.id }), () => ({}), 'console');
  return { api, j, root, git, edit, file, detail };
}

test('接口：窗口改已合并单里的文本文件，记日志和 edits；预览改读现状', async (t) => {
  const { j, root, edit, file, detail } = apiRig(t);
  const d0 = (await detail())[1];
  assert.equal(d0.fileEdit, true);
  const [c0, r0] = await file({ path: 'notes.md', work: '1' });
  assert.equal(c0, 200, r0.error);
  assert.equal(r0.text, '# 笔记\n本单写的\n');
  const body = { id: j.id, path: 'notes.md', sha256: r0.sha256, text: '# 笔记\n本单写的，人工改过\n加一行\n' };
  assert.equal((await edit(body, 'mcp'))[0], 403, 'MCP 不能改');
  assert.equal((await edit(body, 'client'))[0], 403);
  const [c1, r1] = await edit(body);
  assert.equal(c1, 200, r1.error);
  assert.deepEqual([r1.add, r1.del], [2, 1]);
  assert.equal(fs.readFileSync(path.join(root, 'notes.md'), 'utf8'), body.text);
  assert.equal(j.edits.length, 1);
  assert.equal(j.edits[0].path, 'notes.md');
  assert.equal(j.edits[0].after, sha(body.text));
  assert.ok(j.log.includes('人工微调 notes.md（+2 −1）'), j.log);
  const [, pv] = await file({ path: 'notes.md' });
  assert.equal(pv.text, body.text, '改过的文件预览读现状，不读合并时的提交');
  assert.equal(pv.edited, true);
  assert.equal((await detail())[1].edits.length, 1);
  // 拿旧版本号再存：409，不覆盖
  const [c2, r2] = await edit({ ...body, text: '覆盖\n' });
  assert.equal(c2, 409, r2.error);
  assert.equal(fs.readFileSync(path.join(root, 'notes.md'), 'utf8'), body.text);
});

test('接口：没合并 / 已撤销 / 按文件撤销 / 不许的后缀都拒', async (t) => {
  const { j, root, edit } = apiRig(t);
  const text = '改\n', sha256 = sha(fs.readFileSync(path.join(root, 'notes.md')));
  const code = async (b) => (await edit({ id: j.id, path: 'notes.md', sha256, text, ...b }))[0];
  assert.equal(await code({ path: 'a.js', sha256: sha('y\n') }), 400);
  assert.equal(await code({ path: 'nope.md' }), 404);
  j.revertedFiles = ['notes.md'];
  assert.equal(await code({}), 409);
  delete j.revertedFiles;
  j.reverted = true;
  assert.equal(await code({}), 409);
  delete j.reverted;
  j.status = 'awaiting';
  assert.equal(await code({}), 409);
  j.status = 'applied'; j.mode = 'read';
  assert.equal(await code({}), 409);
  assert.equal(fs.readFileSync(path.join(root, 'notes.md'), 'utf8'), '# 笔记\n本单写的\n', '一次都没写');
  assert.equal(j.edits, undefined);
});

// ---- 节点：按本机合并记录核对；微调后再撤销按冲突报错，不把文件写坏 ----
function nodeRig(t) {
  const { remember, revertJob } = require('../../local/node-apply.js');
  const { fileEdit } = require('../../local/node-agent.js');
  const temp = dirOf(t, process.platform === 'win32' ? os.homedir() : os.tmpdir());
  const home = path.join(temp, 'home'), dir = path.join(home, 'conf'), root = path.join(temp, '项目');
  fs.mkdirSync(dir, { recursive: true });
  const prev = Object.fromEntries(['HOME', 'USERPROFILE', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM'].map((k) => [k, process.env[k]]));
  Object.assign(process.env, { HOME: home, USERPROFILE: home, GIT_CONFIG_GLOBAL: path.join(home, '.gitconfig'), GIT_CONFIG_NOSYSTEM: '1' });
  t.after(() => { for (const [k, v] of Object.entries(prev)) if (v === undefined) delete process.env[k]; else process.env[k] = v; });
  gitRepo(root, { 'notes.md': '一\n二\n三\n', 'b.md': 'b\n' }, { localAuthor: true, autocrlf: false });
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
  fs.writeFileSync(path.join(root, 'notes.md'), '一\n本单\n三\n');
  fs.writeFileSync(path.join(root, 'b.md'), 'b 本单\n');
  git('commit', '-qam', '本单');
  const commit = git('rev-parse', 'HEAD');
  const bytes = execFileSync('git', ['diff-tree', '--root', '--no-commit-id', '-r', '-p', '--binary', '-M', commit],
    { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  const hash = sha(bytes);
  const project = { id: 'demo', path: root, label: '项目' }, cfg = { projects: [project] };
  remember(dir, { id: 'one', attempt: 1 }, project, { files: [{ path: 'notes.md' }, { path: 'b.md' }], sha256: hash });
  const rf = path.join(dir, 'node-results', sha(JSON.stringify(['one', 1])) + '.json');
  fs.writeFileSync(rf, JSON.stringify({ ...JSON.parse(fs.readFileSync(rf)), commit }));
  const check = (o) => ({ job: 'one', attempt: 1, project: 'demo', projectPath: root, path: 'notes.md', entry: entry('notes.md'), commit, hash, ...o });
  const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
  const spec = (o) => ({ id: 'rv-' + Math.random(), job: 'one', project: 'demo', attempt: 1, commit, sha256: hash, msg: 'Revert 本单', ...o });
  return { dir, cfg, root, git, check, read, rf, spec, edit: (c) => fileEdit(dir, cfg, c, () => false, { unattended: true }), undo: (s) => revertJob(dir, s, cfg) };
}

test('逐单批准节点按原始路径和内容验微调签名，拒绝改包、过期和重放', async t => {
  const r = nodeRig(t);
  const signer = require('../../local/window-sign.js').windowSigner(r.dir);
  const { fileEdit } = require('../../local/node-agent.js');
  const original = r.read('notes.md'), text = '窗口确认的内容\r\n';
  const c = r.check({ sha: sha(original), text });
  const proof = signer.sign({ action: 'file-edit', id: c.job, path: c.path, sha256: c.sha, text });
  const edit = (patch = {}, now) => fileEdit(r.dir, r.cfg, { ...c, windowProof: proof, ...patch },
    () => false, { publicKey: signer.publicKey, now });
  for (const patch of [{ windowProof: undefined }, { text: '另一份内容' }, { job: 'other' },
    { path: 'b.md' }, { path: 'NOTES.md' }, { path: '.\\notes.md' }, { sha: sha('') }]) {
    const reply = await edit(patch);
    assert.equal(reply.status, 403);
    assert.match(reply.error, /窗口签名/);
  }
  assert.match((await edit({}, () => proof.at + 120001)).error, /批准时间/);
  assert.equal(r.read('notes.md'), original);
  assert.equal((await edit()).ok, true);
  assert.equal(r.read('notes.md'), text);
  assert.match((await edit()).error, /重放/);
});

test('节点：按合并记录核对后写，记下微调过的文件；记录对不上 / 已撤销的拒', async (t) => {
  const r = nodeRig(t);
  const ok = await r.edit(r.check({ sha: sha('一\n本单\n三\n'), text: '一\n本单改\n三\n' }));
  assert.equal(ok.ok, true, ok.error);
  assert.equal(r.read('notes.md'), '一\n本单改\n三\n');
  assert.deepEqual(JSON.parse(fs.readFileSync(r.rf)).edits, ['notes.md']);
  const bad = await r.edit(r.check({ commit: 'f'.repeat(40), sha: sha('一\n本单改\n三\n'), text: 'x\n' }));
  assert.deepEqual([bad.ok, bad.status], [false, 403]);
  const other = await r.edit(r.check({ path: 'zzz.md', entry: entry('zzz.md'), sha: sha('x'), text: 'x\n' }));
  assert.equal(other.ok, false);
  const stale = await r.edit(r.check({ sha: sha('一\n本单\n三\n'), text: '覆盖\n' }));
  assert.deepEqual([stale.ok, stale.status], [false, 409]);
  const rec = JSON.parse(fs.readFileSync(r.rf));
  fs.writeFileSync(r.rf, JSON.stringify({ ...rec, revertedFiles: ['b.md'] }));
  const reverted = await r.edit(r.check({ path: 'b.md', entry: entry('b.md'), sha: sha('b 本单\n'), text: 'b2\n' }));
  assert.deepEqual([reverted.ok, reverted.status], [false, 409]);
  assert.equal(r.read('b.md'), 'b 本单\n');
});

test('节点：微调后整单撤销 / 按文件撤销按冲突报错，文件保持微调后的样子', async (t) => {
  const r = nodeRig(t);
  const text = '一\n本单改\n三\n';
  assert.equal((await r.edit(r.check({ sha: sha('一\n本单\n三\n'), text }))).ok, true);
  const whole = await r.undo(r.spec());
  assert.equal(whole.ok, false, '没提交的微调挡住整单撤销');
  assert.equal(r.read('notes.md'), text);
  const one = await r.undo(r.spec({ files: ['notes.md'] }));
  assert.equal(one.ok, false);
  assert.equal(r.read('notes.md'), text);
  // 人工把微调提交了：撤销补丁对不上，照样报错不写坏
  r.git('commit', '-qam', '人工微调');
  const after = await r.undo(r.spec({ files: ['notes.md'] }));
  assert.equal(after.ok, false);
  assert.match(after.error, /对不上/);
  assert.equal(r.read('notes.md'), text);
  // 没碰过的文件照常能按文件撤销
  const b = await r.undo(r.spec({ files: ['b.md'] }));
  assert.equal(b.ok, true, b.error);
  assert.equal(r.read('b.md'), 'b\n');
  assert.equal(r.read('notes.md'), text);
});

test('节点往返：控制端发微调 → 节点轮询领到、按记录核对后写 → 回执；老节点提示更新', async (t) => {
  const { setImmediate: tick } = require('node:timers/promises');
  const { remember } = require('../../local/node-apply.js');
  const { fileEdit } = require('../../local/node-agent.js');
  const flow = require('../flow.js');
  const baseDir = dirOf(t, process.platform === 'win32' ? os.homedir() : os.tmpdir());
  const root = path.join(baseDir, 'project'), dir = path.join(baseDir, 'control');
  gitRepo(root, { 'notes.md': '原文\n' }, { localAuthor: true, autocrlf: false });
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
  fs.writeFileSync(path.join(root, 'notes.md'), '本单\n');
  git('commit', '-qam', '本单');
  const commit = git('rev-parse', 'HEAD');
  const hash = sha('fixture-patch');
  const project = { id: 'demo', label: '项目', path: root };
  remember(dir, { id: 'rt', attempt: 1 }, project, { files: [{ path: 'notes.md' }], sha256: hash });
  const rf = require('../../local/node-apply.js').recordFile(dir, { id: 'rt', attempt: 1 });
  fs.writeFileSync(rf, JSON.stringify({ ...JSON.parse(fs.readFileSync(rf)), commit }));
  const f = flow({ HOME: baseDir, CONF_DIR: dir }, { noTimers: true, offlineExecutors: true });
  const token = crypto.randomBytes(32).toString('hex');
  platform.privateDir(path.join(dir, 'nodes')); platform.privateWrite(path.join(dir, 'nodes', 'worker.token'), token);
  const j = { id: 'rt', node: 'worker', project: 'demo', nodeAttempt: 1, title: '微调', prompt: '任务', mode: 'write', status: 'applied', applied: true, appliedAt: 1,
    files: [{ path: 'notes.md', st: 'M' }], root, base: commit, commit, sha256: hash, executor: 'codex', cwd: root, createdAt: 1, log: '', from: 'page' };
  f._t.jobs().push(j);
  const post = (route, b) => f.nodes.handle('worker', '/node/' + route, b);
  const hello = (caps) => post('hello', { v: 1, node: 'worker', platform: 'linux', version: 'fixture', concurrency: 1, fileCheck: true, requiresApproval: false, ...caps, projects: [project], executors: [{ id: 'codex' }] });
  const signer = require('../../local/window-sign.js').windowSigner(dir);
  const edit = (b) => f.handle('/flow/file-edit', 'POST', new URLSearchParams(), () => {
    const body = { id: 'rt', path: 'notes.md', sha256: sha('本单\n'), ...b };
    return { ...body, windowProof: signer.sign({ ...body, action: 'file-edit' }) };
  }, 'console');
  const detail = async () => (await f.handle('/flow/job', 'GET', new URLSearchParams({ id: 'rt' }), () => ({}), 'console'))[1];
  // 老节点：没声明 fileEdit
  await hello({});
  assert.equal((await detail()).fileEdit, 'old');
  const [c0, r0] = await edit({ text: '改\n' });
  assert.deepEqual([c0, /太旧/.test(r0.error)], [409, true]);
  // 新节点
  await hello({ fileEdit: true, requiresApproval: true });
  assert.equal((await detail()).fileEdit, true);
  const result = edit({ text: '本单，人工改过\n' });
  let req;
  for (let n = 0; n < 100 && !req; n++) { await tick(); req = (await post('poll', { v: 1, running: [] })).fileEdits?.[0]; }
  assert.ok(req, '节点领到微调');
  assert.equal(req.text, '本单，人工改过\n');
  const reply = await fileEdit(dir, { projects: [project] }, req, () => false, signer);
  assert.equal(reply.ok, true, reply.error);
  await post('file-edit', { id: req.id, ...reply });
  const [c1, r1] = await result;
  assert.equal(c1, 200, r1.error);
  assert.equal(fs.readFileSync(path.join(root, 'notes.md'), 'utf8'), '本单，人工改过\n');
  assert.equal(j.edits[0].path, 'notes.md');
  assert.ok(j.log.includes('人工微调 notes.md（+1 −1）'), j.log);
  // 之后预览：节点读项目里的现状，不读合并时那次提交
  const { fileCheck } = require('../../local/node-agent.js');
  const view = f.handle('/flow/file', 'GET', new URLSearchParams({ id: 'rt', path: 'notes.md' }), () => ({}), 'console');
  let chk;
  for (let n = 0; n < 100 && !chk; n++) { await tick(); chk = (await post('poll', { v: 1, running: [] })).fileChecks?.[0]; }
  assert.equal(chk.edited, true);
  await post('file-check', { id: chk.id, ...(await fileCheck(dir, { projects: [project] }, chk, new Map(), () => false)) });
  const [cv, pv] = await view;
  assert.equal(cv, 200, pv.error);
  assert.deepEqual([pv.text, pv.edited], ['本单，人工改过\n', true]);
  // 节点拒（版本号对不上）：错误照原样带回来
  const again = edit({ text: '再改\n' });
  let req2;
  for (let n = 0; n < 100 && !req2; n++) { await tick(); req2 = (await post('poll', { v: 1, running: [] })).fileEdits?.[0]; }
  await post('file-edit', { id: req2.id, ...(await fileEdit(dir, { projects: [project] }, req2, () => false, signer)) });
  const [c2, r2] = await again;
  assert.deepEqual([c2, /变了/.test(r2.error)], [409, true]);
  assert.equal(j.edits.length, 1);
});
