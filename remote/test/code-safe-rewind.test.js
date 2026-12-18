'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const perfLimit = require('../../tools/test/perf-limit.js'); // 墙钟性能上限只在 VPS 全量里卡
const fs = require('node:fs');
const fsp = fs.promises;
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');

const codeView = require('../code-view.js');
const createCodeSession = require('../code-session.js');
const flowNodes = require('../flow-nodes.js');
const phoneAccess = require('../../local/phone-access.js');
const { createNodeCodeSessions } = require('../../local/node-code-session.js');

function realNative(p) {
  return fs.realpathSync.native ? fs.realpathSync.native(p) : fs.realpathSync(p);
}

function mkTemp(t, prefix = 'vpsc-s1v3-') {
  const base = process.env.VPSC_TEST_TMP || os.tmpdir();
  fs.mkdirSync(base, { recursive: true });
  const dir = realNative(fs.mkdtempSync(path.join(base, prefix)));
  t.after(() => fsp.rm(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 }));
  return dir;
}

function git(cwd, ...args) {
  return cp.execFileSync('git', args, { cwd, windowsHide: true }).toString('utf8').trim();
}

function initRepo(dir, files = { 'a.txt': 'alpha\n', 'b.txt': 'beta\n' }) {
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.name', 'tester');
  git(dir, 'config', 'user.email', 'tester@example.com');
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'init');
}

function makeFakeClaude(root, bodyJs) {
  const script = path.join(root, 'fake-claude-' + Math.random().toString(16).slice(2) + '.js');
  fs.writeFileSync(script, `'use strict';
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('claude 2.1.331'); process.exit(0); }
if (args.includes('--help')) { console.log('--permission-mode default acceptEdits auto plan --permission-prompt-tool'); process.exit(0); }
const toolsIdx = args.indexOf('--tools');
if (toolsIdx >= 0 && args[toolsIdx + 1] === 'default') {
  console.log(JSON.stringify({ type: 'system', subtype: 'init', tools: ['Read', 'Write', 'Edit', 'Bash'] }));
  process.exit(0);
}
const p = fs.readFileSync(0, 'utf8');
const sid = args.includes('--resume') ? args[args.indexOf('--resume') + 1] : 'sid-s1v3';
if (p.trim() === '/context') {
  console.log(JSON.stringify({ type: 'result', session_id: sid, total_cost_usd: 0, result: '' }));
  process.exit(0);
}
${bodyJs}
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: sid, model: 'claude-sonnet-5-5', tools: ['Write'] }));
console.log(JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: 50 }, content: [{ type: 'text', text: 'ok:' + p.trim() }] } }));
console.log(JSON.stringify({ type: 'result', session_id: sid, total_cost_usd: 0.001 }));
`);
  return { cmd: process.execPath, args: [script] };
}

async function waitIdle(get, id, turnsCount, timeoutMs = 30000) {
  const end = Date.now() + timeoutMs;
  const stepMs = 15;
  while (Date.now() < end) {
    const [, d] = await get('/flow/code/session', { id });
    if (!d.running && (turnsCount == null || d.turns.length === turnsCount)) return d;
    await delay(stepMs);
  }
  assert.fail('等待会话空闲超时');
}

function makeControlPlane(t, opts = {}) {
  const root = mkTemp(t, 'vpsc-s1v3-cp-');
  const home = path.join(root, 'home');
  const conf = path.join(root, 'conf');
  const proj = path.join(home, 'proj');
  const proj2 = path.join(home, 'proj2');
  for (const d of [home, conf, proj, proj2]) fs.mkdirSync(d, { recursive: true });
  let clockVal = Date.now();
  const clock = () => clockVal;
  const advance = (ms) => { clockVal += ms; };
  const nodes = flowNodes({
    dir: conf,
    jobs: () => [],
    local: () => ({ name: 'vps', local: true, online: true, projects: [], executors: [] }),
    log: () => {},
    save: () => true,
    beat: () => {},
    finish: async () => {},
    applied: async () => {},
    applySpec: () => ({}),
    now: clock,
  });
  const phoneId = 'rp_s1v3phone001';
  const openCs = () => createCodeSession({
    HOME: home,
    CONF_DIR: conf,
    nodes,
    isPhonePaired: (id) => id === phoneId,
    now: clock,
    ...opts,
  });
  let cs = openCs();
  t.after(async () => { await cs.close(); });
  const get = (p, q = {}, source = 'console') => cs.handle(p, 'GET', new URLSearchParams(q), async () => ({}), source);
  const post = (p, b = {}, source = 'console') => cs.handle(p, 'POST', new URLSearchParams(), async () => b, source, { phoneId });
  const registerNode = async (name, { extra = {}, projects, platform = process.platform } = {}) => {
    await nodes.register({ action: 'add', name });
    await nodes.handle(name, '/node/hello', {
      v: 1, node: name, version: 'v22.0.0', platform, concurrency: 2, requiresApproval: false,
      codeSession: true, ...extra,
      executors: [{ id: 'claude' }, { id: 'codex' }],
      projects: projects || [{ id: 'demo', label: 'Demo', path: proj }, { id: 'other', label: 'Other', path: proj2 }],
    });
  };
  const nodePost = (name, route, body) => nodes.handle(name, '/node/' + route, { v: 1, ...body });
  const restartCs = async () => { await cs.close(); cs = openCs(); return cs; };
  return { root, home, conf, proj, proj2, nodes, get cs() { return cs; }, get, post, registerNode, nodePost, clock, advance, restartCs };
}

async function pollCodeRead(h, nodeName) {
  const end = Date.now() + 5000;
  const stepMs = 10;
  while (Date.now() < end) {
    const p = await h.nodePost(nodeName, 'poll', { running: [] });
    if (p.codeReads?.length) return p.codeReads[0];
    await delay(stepMs);
  }
  assert.fail('等待节点 codeRead 超时');
}

// ----------------------------------------------------------------------------
// 1. 复审 A 表三组重复行 + 两段相同上下文：一律 conflict，文件逐字节不动，绝无 merge
// ----------------------------------------------------------------------------
test('复审 A 表三组重复行与两段相同上下文均判 conflict，文件逐字节不动且无 merge 类型', async (t) => {
  const cases = [
    { name: 'A1 bab/babb/abbb', s1: 'b\na\nb\n', e1: 'b\na\nb\nb\n', cur: 'a\nb\nb\nb\n' },
    { name: 'A2 aabaa/aabaab/bab', s1: 'a\na\nb\na\na\n', e1: 'a\na\nb\na\na\nb\n', cur: 'b\na\nb\n' },
    { name: 'A3 babb/bab/abb', s1: 'b\na\nb\nb\n', e1: 'b\na\nb\n', cur: 'a\nb\nb\n' },
    {
      name: '两段相同上下文',
      s1: 'h\nx\ny\nz\nmid\nx\ny\nz\nt\n',
      e1: 'h\nx\nY1\nz\nmid\nx\ny\nz\nt\n',
      cur: 'h\nx\nY1\nz\nmid\nx\nY2\nz\nt\n',
    },
  ];
  for (const c of cases) {
    const repo = mkTemp(t, 'vpsc-a-');
    initRepo(repo, { 'f.txt': c.s1, 'untouched.txt': 'keep-me\n' });
    const sid = 'cs11111111-1111-4111-8111-111111111111';
    const base = await codeView.takeSnapshot(repo, sid, 'base');
    const t1s = await codeView.takeSnapshot(repo, sid, 't1-start', { parentCommit: base.commit });
    fs.writeFileSync(path.join(repo, 'f.txt'), c.e1);
    const t1e = await codeView.takeSnapshot(repo, sid, 't1-end', { parentCommit: t1s.commit });
    fs.writeFileSync(path.join(repo, 'f.txt'), c.cur);
    fs.writeFileSync(path.join(repo, 'untouched.txt'), 'user-edited-other\n');
    fs.writeFileSync(path.join(repo, 'user-new.txt'), 'brand-new\n');

    const session = { id: sid, baseCommit: base.commit, turns: [{ n: 1, startCommit: t1s.commit, endCommit: t1e.commit }] };
    const prev = await codeView.previewRewind(repo, session, 1);
    assert.equal(prev.files.length, 0, c.name);
    assert.equal(prev.conflicts.length, 1, c.name);
    assert.equal(prev.conflicts[0].path, 'f.txt', c.name);
    assert.equal(prev.conflicts[0].how, 'conflict', c.name);
    assert.match(prev.conflicts[0].why, /这一轮之后被别处改过/, c.name);

    const execRes = await codeView.executeRewind(repo, session, 1, { sessionId: sid });
    assert.equal(execRes.files.length, 0, c.name);
    assert.equal(execRes.kept.length, 1, c.name);
    assert.equal(execRes.kept[0].path, 'f.txt', c.name);
    assert.equal(fs.readFileSync(path.join(repo, 'f.txt'), 'utf8'), c.cur, c.name + ' 逐字节不动');
    assert.equal(fs.readFileSync(path.join(repo, 'untouched.txt'), 'utf8'), 'user-edited-other\n');
    assert.equal(fs.readFileSync(path.join(repo, 'user-new.txt'), 'utf8'), 'brand-new\n');
  }
});

// ----------------------------------------------------------------------------
// 2. 状态链全场景：轮后被改、两轮之间被改、新建后被改、删除后同名重建(复审 E)、只改可执行位
// ----------------------------------------------------------------------------
test('状态链：轮后/两轮之间/新建后/删后同名重建(复审 E)/可执行位变化全部准确判定', async (t) => {
  const repo = mkTemp(t, 'vpsc-chain-');
  initRepo(repo, {
    'clean.txt': 'v0\n',
    'after.txt': 'a0\n',
    'between.txt': 'b0\n',
    'del-recreate-src.txt': 'init\n',
    'recreate-del.txt': 'rd0\n',
    'script.sh': '#!/bin/sh\necho hi\n',
    'mode-drift.sh': '#!/bin/sh\necho x\n',
  });
  const sid = 'cs22222222-2222-4222-8222-222222222222';
  const base = await codeView.takeSnapshot(repo, sid, 'base');

  // Turn 1
  const t1s = await codeView.takeSnapshot(repo, sid, 't1-start', { parentCommit: base.commit });
  fs.writeFileSync(path.join(repo, 'clean.txt'), 'v1\n');
  fs.writeFileSync(path.join(repo, 'after.txt'), 'a1\n');
  fs.writeFileSync(path.join(repo, 'between.txt'), 'b1\n');
  fs.writeFileSync(path.join(repo, 'created.txt'), 'c1\n');
  fs.writeFileSync(path.join(repo, 'e-recreate.txt'), 'same-content\n');
  fs.unlinkSync(path.join(repo, 'recreate-del.txt'));
  if (process.platform !== 'win32') {
    fs.chmodSync(path.join(repo, 'script.sh'), 0o755);
    fs.writeFileSync(path.join(repo, 'mode-drift.sh'), '#!/bin/sh\necho y\n');
  }
  const t1e = await codeView.takeSnapshot(repo, sid, 't1-end', { parentCommit: t1s.commit });

  // 两轮之间外部改 between.txt
  fs.writeFileSync(path.join(repo, 'between.txt'), 'b-external\n');

  // Turn 2
  const t2s = await codeView.takeSnapshot(repo, sid, 't2-start', { parentCommit: t1e.commit });
  fs.writeFileSync(path.join(repo, 'clean.txt'), 'v2\n');
  fs.writeFileSync(path.join(repo, 'between.txt'), 'b2\n');
  fs.unlinkSync(path.join(repo, 'e-recreate.txt'));
  fs.writeFileSync(path.join(repo, 'recreate-del.txt'), 'rd0\n');
  const t2e = await codeView.takeSnapshot(repo, sid, 't2-end', { parentCommit: t2s.commit });

  // Turn 2 之后外部改动
  fs.writeFileSync(path.join(repo, 'after.txt'), 'a-after\n');
  fs.writeFileSync(path.join(repo, 'created.txt'), 'c-edited\n');
  // 复审 E：第 1 轮新建、第 2 轮删除，用户以完全相同内容重建
  fs.writeFileSync(path.join(repo, 'e-recreate.txt'), 'same-content\n');
  // 复审 E 反向：第 1 轮删除、第 2 轮重建，用户删除
  fs.unlinkSync(path.join(repo, 'recreate-del.txt'));
  // 只改可执行位
  if (process.platform !== 'win32') {
    fs.chmodSync(path.join(repo, 'mode-drift.sh'), 0o755);
  }

  const session = {
    id: sid,
    baseCommit: base.commit,
    turns: [
      { n: 1, startCommit: t1s.commit, endCommit: t1e.commit },
      { n: 2, startCommit: t2s.commit, endCommit: t2e.commit },
    ],
  };

  const prev = await codeView.previewRewind(repo, session, 1);
  const restorePaths = prev.files.map((f) => f.path).sort();
  const conflictMap = new Map(prev.conflicts.map((c) => [c.path, c]));

  assert.ok(restorePaths.includes('clean.txt'));
  assert.equal(prev.files.every((f) => f.how === 'restore'), true);
  assert.match(conflictMap.get('after.txt')?.why || '', /这一轮之后被别处改过/);
  assert.match(conflictMap.get('between.txt')?.why || '', /第 2 轮和第 1 轮之间被别处改过/);
  assert.match(conflictMap.get('created.txt')?.why || '', /这一轮之后被别处改过/);
  assert.match(conflictMap.get('e-recreate.txt')?.why || '', /这一轮之后被别处改过/);
  assert.match(conflictMap.get('recreate-del.txt')?.why || '', /这一轮之后被别处改过/);

  if (process.platform !== 'win32') {
    assert.ok(restorePaths.includes('script.sh'));
    assert.match(conflictMap.get('mode-drift.sh')?.why || '', /这一轮之后被别处改过/);
  }

  const res = await codeView.executeRewind(repo, session, 1, { sessionId: sid });
  assert.equal(fs.readFileSync(path.join(repo, 'clean.txt'), 'utf8'), 'v0\n');
  assert.equal(fs.readFileSync(path.join(repo, 'after.txt'), 'utf8'), 'a-after\n');
  assert.equal(fs.readFileSync(path.join(repo, 'between.txt'), 'utf8'), 'b2\n');
  assert.equal(fs.readFileSync(path.join(repo, 'created.txt'), 'utf8'), 'c-edited\n');
  assert.equal(fs.readFileSync(path.join(repo, 'e-recreate.txt'), 'utf8'), 'same-content\n');
  assert.equal(fs.existsSync(path.join(repo, 'recreate-del.txt')), false);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(path.join(repo, 'script.sh')).mode & 0o111, 0, '只改可执行位被准确退回 0644');
    assert.notEqual(fs.statSync(path.join(repo, 'mode-drift.sh')).mode & 0o111, 0, '外部改可执行位不动');
  }
  assert.ok(res.files.some((f) => f.path === 'clean.txt'));
});

// ----------------------------------------------------------------------------
// 3. 缺快照的轮 + 无关 changedFiles → 范围内文件全部冲突（复审 F）
// ----------------------------------------------------------------------------
test('缺快照的轮带无关 changedFiles 仍将相邻可用快照间全部改动判 conflict（复审 F）', async (t) => {
  const repo = mkTemp(t, 'vpsc-f-');
  initRepo(repo, { 'main.rs': 'fn main() {}\n', 'safe.txt': 's0\n', 'other.txt': 'o0\n' });
  const sid = 'cs33333333-3333-4333-8333-333333333333';
  const base = await codeView.takeSnapshot(repo, sid, 'base');

  const t1s = await codeView.takeSnapshot(repo, sid, 't1-start', { parentCommit: base.commit });
  fs.writeFileSync(path.join(repo, 'safe.txt'), 's1\n');
  const t1e = await codeView.takeSnapshot(repo, sid, 't1-end', { parentCommit: t1s.commit });

  // 第 2 轮：删了 main.rs 但缺少 endCommit，且 changedFiles 只有无关的 other.txt
  const t2s = await codeView.takeSnapshot(repo, sid, 't2-start', { parentCommit: t1e.commit });
  fs.unlinkSync(path.join(repo, 'main.rs'));

  // 第 3 轮：重新创建 main.rs
  const t3s = await codeView.takeSnapshot(repo, sid, 't3-start', { parentCommit: t2s.commit });
  fs.writeFileSync(path.join(repo, 'main.rs'), 'fn main() { println!("rebuilt"); }\n');
  const t3e = await codeView.takeSnapshot(repo, sid, 't3-end', { parentCommit: t3s.commit });

  const session = {
    id: sid,
    baseCommit: base.commit,
    turns: [
      { n: 1, startCommit: t1s.commit, endCommit: t1e.commit },
      { n: 2, startCommit: t2s.commit, endCommit: '', changedFiles: [{ path: 'other.txt', st: 'M' }] },
      { n: 3, startCommit: t3s.commit, endCommit: t3e.commit },
    ],
  };

  const prev = await codeView.previewRewind(repo, session, 1);
  const cMap = new Map(prev.conflicts.map((c) => [c.path, c]));
  assert.ok(cMap.has('main.rs'), 'main.rs 必须被判冲突而非 restore');
  assert.match(cMap.get('main.rs').why, /第 2 轮的快照不完整/);
  assert.deepEqual(prev.files.map((f) => f.path), ['safe.txt']);

  // 最后一轮缺 endCommit：不向对象库写入新 blob，且工作区改动全部判 conflict
  const repo2 = mkTemp(t, 'vpsc-f2-');
  initRepo(repo2, { 'x.txt': 'x0\n' });
  const b2 = await codeView.takeSnapshot(repo2, sid, 'base');
  const s2 = await codeView.takeSnapshot(repo2, sid, 't1-start', { parentCommit: b2.commit });
  const freshContent = 'unseen-preview-blob-' + Date.now() + '\n';
  fs.writeFileSync(path.join(repo2, 'x.txt'), freshContent);
  fs.writeFileSync(path.join(repo2, 'untracked-new.txt'), 'new-in-incomplete-turn\n');
  const prev2 = await codeView.previewRewind(repo2, {
    id: sid, baseCommit: b2.commit, turns: [{ n: 1, startCommit: s2.commit, endCommit: '' }],
  }, 1);
  assert.equal(prev2.files.length, 0);
  const cPaths2 = prev2.conflicts.map((c) => c.path).sort();
  assert.deepEqual(cPaths2, ['untracked-new.txt', 'x.txt']);
  const oidFresh = git(repo2, 'hash-object', '--no-filters', 'x.txt');
  assert.throws(() => git(repo2, 'cat-file', '-e', oidFresh), '只读预览不向对象库写入 blob');
});

// ----------------------------------------------------------------------------
// 4. 软链接、大小写别名（模拟 Windows）、重命名一头冲突、父目录软链接、硬链接、__proto__
// ----------------------------------------------------------------------------
test('软链接、模拟 Windows 大小写别名、重命名一头冲突、硬链接与 __proto__ 文件名', async (t) => {
  // 4a. 软链接
  const repoSym = mkTemp(t, 'vpsc-sym-');
  initRepo(repoSym, { 'target.txt': 'tgt\n', 'link.txt': 'plain-v0\n' });
  const sid = 'cs44444444-4444-4444-8444-444444444444';
  const bSym = await codeView.takeSnapshot(repoSym, sid, 'base');
  const s1 = await codeView.takeSnapshot(repoSym, sid, 't1-start', { parentCommit: bSym.commit });
  fs.unlinkSync(path.join(repoSym, 'link.txt'));
  let symlinkOk = true;
  try {
    fs.symlinkSync('target.txt', path.join(repoSym, 'link.txt'));
  } catch (e) {
    // Windows 没开开发者模式 / 没有建软链接权限时跳过这一小段
    if (e.code !== 'EPERM') throw e;
    symlinkOk = false;
    t.diagnostic('没有建软链接的权限（EPERM），跳过 4a 软链接一段');
  }
  if (symlinkOk) {
    const e1 = await codeView.takeSnapshot(repoSym, sid, 't1-end', { parentCommit: s1.commit });
    const prevSym = await codeView.previewRewind(repoSym, { id: sid, baseCommit: bSym.commit, turns: [{ n: 1, startCommit: s1.commit, endCommit: e1.commit }] }, 1);
    assert.equal(prevSym.files.length, 0);
    assert.equal(prevSym.conflicts[0].path, 'link.txt');
    assert.equal(prevSym.conflicts[0].noOverwrite, true);
    // 即使 overwrite 也不覆盖软链接
    const exSym = await codeView.executeRewind(repoSym, { id: sid, baseCommit: bSym.commit, turns: [{ n: 1, startCommit: s1.commit, endCommit: e1.commit }] }, 1, { sessionId: sid, overwrite: ['link.txt'] });
    assert.equal(exSym.files.length, 0);
    assert.equal(fs.lstatSync(path.join(repoSym, 'link.txt')).isSymbolicLink(), true);
  }

  // 4b. 大小写别名（模拟 Windows）
  const repoCase = mkTemp(t, 'vpsc-case-');
  initRepo(repoCase, { 'foo.txt': 'hello\n' });
  // 这段靠「磁盘区分大小写」才能造出 foo.txt / Foo.txt 两个名字；磁盘本身不分大小写（Windows、macOS 默认）时造不出来，跳过
  const caseSensitiveDisk = !fs.existsSync(path.join(repoCase, 'FOO.TXT'));
  if (!caseSensitiveDisk) t.diagnostic('磁盘不区分大小写，跳过 4b 大小写别名一段');
  if (caseSensitiveDisk) {
  const bCase = await codeView.takeSnapshot(repoCase, sid, 'base');
  const cs1 = await codeView.takeSnapshot(repoCase, sid, 't1-start', { parentCommit: bCase.commit });
  fs.unlinkSync(path.join(repoCase, 'foo.txt'));
  fs.writeFileSync(path.join(repoCase, 'Foo.txt'), 'hello\n');
  const ce1 = await codeView.takeSnapshot(repoCase, sid, 't1-end', { parentCommit: cs1.commit });
  const prevCase = await codeView.previewRewind(repoCase, { id: sid, baseCommit: bCase.commit, turns: [{ n: 1, startCommit: cs1.commit, endCommit: ce1.commit }] }, 1, { platformName: 'win32', caseInsensitive: true });
  assert.equal(prevCase.files.length, 0);
  const casePaths = prevCase.conflicts.map((c) => c.path).sort();
  assert.deepEqual(casePaths, ['Foo.txt', 'foo.txt']);
  assert.ok(prevCase.conflicts.every((c) => c.noOverwrite === true && /大小写/.test(c.why)));
  }

  // 4c. 重命名一头冲突 → 两头都冲突
  const repoRen = mkTemp(t, 'vpsc-ren-');
  initRepo(repoRen, { 'old.txt': 'rename-body\n', 'ok.txt': 'ok0\n' });
  const bRen = await codeView.takeSnapshot(repoRen, sid, 'base');
  const rs1 = await codeView.takeSnapshot(repoRen, sid, 't1-start', { parentCommit: bRen.commit });
  fs.renameSync(path.join(repoRen, 'old.txt'), path.join(repoRen, 'new.txt'));
  fs.writeFileSync(path.join(repoRen, 'ok.txt'), 'ok1\n');
  const re1 = await codeView.takeSnapshot(repoRen, sid, 't1-end', { parentCommit: rs1.commit });
  // 用户改了 new.txt（一头冲突）
  fs.writeFileSync(path.join(repoRen, 'new.txt'), 'user-modified-new\n');
  const prevRen = await codeView.previewRewind(repoRen, { id: sid, baseCommit: bRen.commit, turns: [{ n: 1, startCommit: rs1.commit, endCommit: re1.commit }] }, 1);
  assert.deepEqual(prevRen.files.map((f) => f.path), ['ok.txt']);
  assert.deepEqual(prevRen.conflicts.map((c) => c.path).sort(), ['new.txt', 'old.txt']);
  const exRen = await codeView.executeRewind(repoRen, { id: sid, baseCommit: bRen.commit, turns: [{ n: 1, startCommit: rs1.commit, endCommit: re1.commit }] }, 1, { sessionId: sid });
  assert.equal(fs.existsSync(path.join(repoRen, 'old.txt')), false, '重命名旧名不恢复');
  assert.equal(fs.readFileSync(path.join(repoRen, 'new.txt'), 'utf8'), 'user-modified-new\n', '重命名新名不动');
  assert.equal(fs.readFileSync(path.join(repoRen, 'ok.txt'), 'utf8'), 'ok0\n');
  assert.equal(exRen.kept.length, 2);

  // 4d. 硬链接另一头不变 & __proto__ 文件名正常撤回与找回
  const repoHl = mkTemp(t, 'vpsc-hl-');
  initRepo(repoHl, { 'hl.txt': 'hl-v0\n', ['__proto__']: 'proto-v0\n' });
  const bHl = await codeView.takeSnapshot(repoHl, sid, 'base');
  const hs1 = await codeView.takeSnapshot(repoHl, sid, 't1-start', { parentCommit: bHl.commit });
  fs.writeFileSync(path.join(repoHl, 'hl.txt'), 'hl-v1\n');
  fs.writeFileSync(path.join(repoHl, '__proto__'), 'proto-v1\n');
  const he1 = await codeView.takeSnapshot(repoHl, sid, 't1-end', { parentCommit: hs1.commit });
  fs.linkSync(path.join(repoHl, 'hl.txt'), path.join(repoHl, 'hl-peer.txt'));
  const exHl = await codeView.executeRewind(repoHl, { id: sid, baseCommit: bHl.commit, turns: [{ n: 1, startCommit: hs1.commit, endCommit: he1.commit }] }, 1, { sessionId: sid });
  assert.equal(fs.readFileSync(path.join(repoHl, 'hl.txt'), 'utf8'), 'hl-v0\n');
  assert.equal(fs.readFileSync(path.join(repoHl, 'hl-peer.txt'), 'utf8'), 'hl-v1\n', '同目录临时文件改名不破坏硬链接另一头');
  assert.equal(fs.readFileSync(path.join(repoHl, '__proto__'), 'utf8'), 'proto-v0\n');
  // JSON 往返后找回 __proto__
  const undoRec = JSON.parse(JSON.stringify({
    at: Date.now(), commit: exHl.undoCommit, files: exHl.files.map((f) => f.path),
    after: exHl.after, before: exHl.before, sessionId: sid, realCwd: exHl.realCwd,
  }));
  const uRes = await codeView.undoRewind(repoHl, undoRec, { sessionId: sid });
  assert.ok(uRes.files.some((f) => f.path === '__proto__'));
  assert.equal(fs.readFileSync(path.join(repoHl, '__proto__'), 'utf8'), 'proto-v1\n');

  // 4e. 父目录软链接指向项目外：静态判 conflict 且 noOverwrite；snapshotTree 绝不把外部文件拍进对象库
  const outerDir = mkTemp(t, 'vpsc-outer-');
  const outerSecret = 'OUTSIDE-PROJECT-FILE-CONTENT\n';
  fs.writeFileSync(path.join(outerDir, 'leak.txt'), outerSecret);
  const repoParentSym = mkTemp(t, 'vpsc-psym-');
  initRepo(repoParentSym, { 'sub/leak.txt': 'inside-v0\n' });
  const bPs = await codeView.takeSnapshot(repoParentSym, sid, 'base');
  const ps1 = await codeView.takeSnapshot(repoParentSym, sid, 't1-start', { parentCommit: bPs.commit });
  fs.writeFileSync(path.join(repoParentSym, 'sub/leak.txt'), 'inside-v1\n');
  const pe1 = await codeView.takeSnapshot(repoParentSym, sid, 't1-end', { parentCommit: ps1.commit });
  fs.rmSync(path.join(repoParentSym, 'sub'), { recursive: true, force: true });
  fs.symlinkSync(outerDir, path.join(repoParentSym, 'sub'), process.platform === 'win32' ? 'junction' : 'dir');
  const prevPs = await codeView.previewRewind(repoParentSym, { id: sid, baseCommit: bPs.commit, turns: [{ n: 1, startCommit: ps1.commit, endCommit: pe1.commit }] }, 1);
  assert.equal(prevPs.files.length, 0);
  assert.equal(prevPs.conflicts[0].path, 'sub/leak.txt');
  assert.equal(prevPs.conflicts[0].noOverwrite, true);
  assert.match(prevPs.conflicts[0].why, /符号链接|目录联接/);
  await codeView.snapshotTree(repoParentSym);
  const outerOid = cp.execFileSync('git', ['hash-object', '--no-filters', '--stdin'], { cwd: repoParentSym, input: outerSecret, windowsHide: true }).toString('utf8').trim();
  assert.throws(() => git(repoParentSym, 'cat-file', '-e', outerOid), '父目录软链接后的外部内容绝不能拍进对象库');
  assert.equal(fs.readFileSync(path.join(outerDir, 'leak.txt'), 'utf8'), outerSecret);
});

// ----------------------------------------------------------------------------
// 5. 被 .gitignore 挡住的计划内文件 → 冲突且不进对象库；快照读文件 EBUSY → 整次撤回不做
// ----------------------------------------------------------------------------
test('被忽略的计划内文件判冲突且不拍进对象库；快照读文件 EBUSY 整次撤回不做', async (t) => {
  const repo = mkTemp(t, 'vpsc-ign-');
  initRepo(repo, { 'a.txt': 'a0\n' });
  const sid = 'cs55555555-5555-4555-8555-555555555555';
  const base = await codeView.takeSnapshot(repo, sid, 'base');
  const t1s = await codeView.takeSnapshot(repo, sid, 't1-start', { parentCommit: base.commit });
  const secretContent = 'ignored-secret-payload-' + Date.now() + '\n';
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a1\n');
  fs.writeFileSync(path.join(repo, 'secret.log'), secretContent);
  const t1e = await codeView.takeSnapshot(repo, sid, 't1-end', { parentCommit: t1s.commit });

  // 之后被 .gitignore 挡住且未跟踪，改写新私密内容
  const newSecret = 'brand-new-secret-never-in-git-' + Date.now() + '\n';
  fs.writeFileSync(path.join(repo, '.gitignore'), '*.log\n');
  fs.writeFileSync(path.join(repo, 'secret.log'), newSecret);
  const newSecretOid = git(repo, 'hash-object', '--no-filters', 'secret.log');

  const sess = { id: sid, baseCommit: base.commit, turns: [{ n: 1, startCommit: t1s.commit, endCommit: t1e.commit }] };
  const prev = await codeView.previewRewind(repo, sess, 1);
  assert.deepEqual(prev.files.map((f) => f.path), ['a.txt']);
  assert.equal(prev.conflicts.length, 1);
  assert.equal(prev.conflicts[0].path, 'secret.log');
  assert.match(prev.conflicts[0].why, /忽略规则挡着，存不了底/);
  assert.equal(prev.conflicts[0].noOverwrite, true);

  // 即使传 overwrite 也不强制覆盖、也不把 newSecret 拍进对象库
  const ex = await codeView.executeRewind(repo, sess, 1, { sessionId: sid, overwrite: ['secret.log'] });
  assert.deepEqual(ex.files.map((f) => f.path), ['a.txt']);
  assert.equal(fs.readFileSync(path.join(repo, 'secret.log'), 'utf8'), newSecret);
  assert.throws(() => git(repo, 'cat-file', '-e', newSecretOid), '被忽略文件内容绝不能拍进对象库');

  // 快照阶段对计划内文件注入 EBUSY（不靠权限位，替换 fsp.lstat）→ 整次撤回不做
  const repoBusy = mkTemp(t, 'vpsc-busy-');
  initRepo(repoBusy, { 'a.txt': 'a0\n', 'b.txt': 'b0\n' });
  const bb = await codeView.takeSnapshot(repoBusy, sid, 'base');
  const bs1 = await codeView.takeSnapshot(repoBusy, sid, 't1-start', { parentCommit: bb.commit });
  fs.writeFileSync(path.join(repoBusy, 'a.txt'), 'a1\n');
  fs.writeFileSync(path.join(repoBusy, 'b.txt'), 'b1\n');
  const be1 = await codeView.takeSnapshot(repoBusy, sid, 't1-end', { parentCommit: bs1.commit });
  const busySess = { id: sid, baseCommit: bb.commit, turns: [{ n: 1, startCommit: bs1.commit, endCommit: be1.commit }] };

  const origLstat = fsp.lstat;
  let planPassed = false;
  let injected = false;
  // 先在预览阶段测试读文件 EBUSY → 该文件判 conflict「读不了这个文件」
  fsp.lstat = async function (p, ...args) {
    if (String(p).endsWith(path.sep + 'b.txt')) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    return origLstat.call(this, p, ...args);
  };
  try {
    const pBusy = await codeView.previewRewind(repoBusy, busySess, 1);
    assert.deepEqual(pBusy.files.map((f) => f.path), ['a.txt']);
    assert.equal(pBusy.conflicts[0].path, 'b.txt');
    assert.match(pBusy.conflicts[0].why, /读不了这个文件/);
  } finally {
    fsp.lstat = origLstat;
  }

  // 再在拍存底阶段（plan 通过后第二次碰到 a.txt）注入 EBUSY → 整次撤回失败，磁盘任何文件都没动
  let aHits = 0;
  fsp.lstat = async function (p, ...args) {
    if (String(p).endsWith(path.sep + 'a.txt')) {
      aHits++;
      if (aHits >= 2 && !injected) {
        injected = true;
        planPassed = true;
        throw Object.assign(new Error('EBUSY snapshot'), { code: 'EBUSY' });
      }
    }
    return origLstat.call(this, p, ...args);
  };
  try {
    await assert.rejects(() => codeView.executeRewind(repoBusy, busySess, 1, { sessionId: sid }), /EBUSY/);
    assert.equal(planPassed, true);
    assert.equal(fs.readFileSync(path.join(repoBusy, 'a.txt'), 'utf8'), 'a1\n', '快照失败不能动 a.txt');
    assert.equal(fs.readFileSync(path.join(repoBusy, 'b.txt'), 'utf8'), 'b1\n', '快照失败不能动 b.txt');
  } finally {
    fsp.lstat = origLstat;
  }
});

// ----------------------------------------------------------------------------
// 6. 竞态防护：改名前一刻被改、EBUSY 重试间隙被改、删前一刻被改 → 都不覆盖
// ----------------------------------------------------------------------------
test('改名前一刻被改、EBUSY 重试间隙被改、删前一刻被改均跳过不覆盖并记入 kept', async (t) => {
  const sid = 'cs66666666-6666-4666-8666-666666666666';

  // 6a. 改名前一刻（临时文件写完后、rename 前）目标被外部修改
  const r1 = mkTemp(t, 'vpsc-race1-');
  initRepo(r1, { 'a.txt': 'a0\n' });
  const b1 = await codeView.takeSnapshot(r1, sid, 'base');
  const s1 = await codeView.takeSnapshot(r1, sid, 't1-start', { parentCommit: b1.commit });
  fs.writeFileSync(path.join(r1, 'a.txt'), 'a1\n');
  const e1 = await codeView.takeSnapshot(r1, sid, 't1-end', { parentCommit: s1.commit });
  const origOpen = fsp.open;
  let raced1 = false;
  fsp.open = async function (p, ...args) {
    const fh = await origOpen.call(this, p, ...args);
    if (!raced1 && String(p).includes('.vpsc-rw-')) {
      raced1 = true;
      fs.writeFileSync(path.join(r1, 'a.txt'), 'user-saved-before-rename\n');
    }
    return fh;
  };
  try {
    const res1 = await codeView.executeRewind(r1, { id: sid, baseCommit: b1.commit, turns: [{ n: 1, startCommit: s1.commit, endCommit: e1.commit }] }, 1, { sessionId: sid });
    assert.equal(res1.files.length, 0);
    assert.equal(res1.kept.length, 1);
    assert.match(res1.kept[0].why, /刚被别处改过/);
    assert.equal(fs.readFileSync(path.join(r1, 'a.txt'), 'utf8'), 'user-saved-before-rename\n');
  } finally {
    fsp.open = origOpen;
  }

  // 6b. EBUSY 重试间隙被改：第一次 rename 抛 EBUSY 并写入新内容 → 第二次重试前核对发现变化，不覆盖
  const r2 = mkTemp(t, 'vpsc-race2-');
  initRepo(r2, { 'a.txt': 'a0\n' });
  const b2 = await codeView.takeSnapshot(r2, sid, 'base');
  const s2 = await codeView.takeSnapshot(r2, sid, 't1-start', { parentCommit: b2.commit });
  fs.writeFileSync(path.join(r2, 'a.txt'), 'a1\n');
  const e2 = await codeView.takeSnapshot(r2, sid, 't1-end', { parentCommit: s2.commit });
  const origRename = fsp.rename;
  let renameHits = 0;
  fsp.rename = async function (src, dst) {
    if (String(dst).endsWith(path.sep + 'a.txt')) {
      renameHits++;
      if (renameHits === 1) {
        fs.writeFileSync(dst, 'user-saved-in-ebusy-gap\n');
        throw Object.assign(new Error('EBUSY simulated'), { code: 'EBUSY' });
      }
    }
    return origRename.call(this, src, dst);
  };
  try {
    const res2 = await codeView.executeRewind(r2, { id: sid, baseCommit: b2.commit, turns: [{ n: 1, startCommit: s2.commit, endCommit: e2.commit }] }, 1, { sessionId: sid });
    assert.equal(renameHits, 1, '重试前核对到变化后不应再次 rename');
    assert.equal(res2.files.length, 0);
    assert.equal(res2.kept.length, 1);
    assert.match(res2.kept[0].why, /刚被别处改过/);
    assert.equal(fs.readFileSync(path.join(r2, 'a.txt'), 'utf8'), 'user-saved-in-ebusy-gap\n');
  } finally {
    fsp.rename = origRename;
  }

  // 6c. 删前一刻被改：在删前第二次 readDiskFileState 触发时改写文件 → 不删除，记入 kept
  const r3 = mkTemp(t, 'vpsc-race3-');
  initRepo(r3, { 'keep.txt': 'k0\n' });
  const b3 = await codeView.takeSnapshot(r3, sid, 'base');
  const s3 = await codeView.takeSnapshot(r3, sid, 't1-start', { parentCommit: b3.commit });
  fs.writeFileSync(path.join(r3, 'added.txt'), 'add1\n');
  const e3 = await codeView.takeSnapshot(r3, sid, 't1-end', { parentCommit: s3.commit });
  const origReadFile = fsp.readFile;
  let readHits = 0;
  fsp.readFile = async function (p, ...args) {
    if (String(p).endsWith(path.sep + 'added.txt')) {
      readHits++;
      if (readHits === 2) {
        fs.writeFileSync(p, 'user-edited-before-unlink\n');
      }
    }
    return origReadFile.call(this, p, ...args);
  };
  try {
    const res3 = await codeView.executeRewind(r3, { id: sid, baseCommit: b3.commit, turns: [{ n: 1, startCommit: s3.commit, endCommit: e3.commit }] }, 1, { sessionId: sid });
    assert.equal(res3.files.length, 0);
    assert.equal(res3.kept.length, 1);
    assert.match(res3.kept[0].why, /刚被别处改过/);
    assert.equal(fs.readFileSync(path.join(r3, 'added.txt'), 'utf8'), 'user-edited-before-unlink\n');
  } finally {
    fsp.readFile = origReadFile;
  }
});

// ----------------------------------------------------------------------------
// 7. 写到一半失败回滚 + 回滚失败留 undo 找回 + 引用切换失败 + 归属核对 + 排队 409 + 锁释放不继承
// ----------------------------------------------------------------------------
test('中途失败回滚与保留 undo、引用切换失败提示、归属校验、排队 expectUpd 409、目录锁释放失效', async (t) => {
  const root = mkTemp(t, 'vpsc-s7-');
  const home = path.join(root, 'home');
  const conf = path.join(root, 'conf');
  const repo = path.join(home, 'repo');
  const repo2 = path.join(home, 'repo2');
  for (const d of [home, conf, repo, repo2]) fs.mkdirSync(d, { recursive: true });
  initRepo(repo, { 'a.txt': 'a0\n', 'b.txt': 'b0\n' });
  initRepo(repo2, { 'a.txt': 'other-a0\n' });

  const fakeBin = makeFakeClaude(root, `
if (p.includes('第一轮')) {
  fs.writeFileSync(path.join(process.cwd(), 'a.txt'), 'a1\\n');
  fs.writeFileSync(path.join(process.cwd(), 'b.txt'), 'b1\\n');
}
if (p.includes('重来')) {
  fs.writeFileSync(path.join(process.cwd(), 'a.txt'), 'a-restarted\\n');
}
`);
  let failNextSessionSave = false;
  const cs = createCodeSession({
    HOME: home,
    CONF_DIR: conf,
    local: { env: {}, dirs: () => [repo, repo2] },
    bins: { claude: fakeBin },
    renameFile: async (src, dst) => {
      if (failNextSessionSave && String(dst).endsWith('.json')) {
        failNextSessionSave = false;
        throw Object.assign(new Error('ENOSPC session save'), { code: 'ENOSPC' });
      }
      return fsp.rename(src, dst);
    },
  });
  t.after(() => cs.close());
  const get = (p, q = {}) => cs.handle(p, 'GET', new URLSearchParams(q), async () => ({}), 'console');
  const post = (p, b = {}, source = 'console') => cs.handle(p, 'POST', new URLSearchParams(), async () => b, source);

  const [, s1] = await post('/flow/code/session', { action: 'send', executor: 'claude', cwd: repo, text: '第一轮' });
  const d1 = await waitIdle(get, s1.id, 1);

  // 7a. 写第 2 个文件 b.txt 注入 EPERM，同时回滚第 1 个文件 a.txt 也注入 EPERM → 双报原始错误与回滚结果，会话留 undo 可找回
  const origRename = fsp.rename;
  let aRenameCount = 0;
  fsp.rename = async function (src, dst) {
    if (String(dst).endsWith(path.sep + 'b.txt')) {
      throw Object.assign(new Error('EPERM on b'), { code: 'EPERM' });
    }
    if (String(dst).endsWith(path.sep + 'a.txt')) {
      aRenameCount++;
      // 回滚 a.txt 每次都失败（Windows 上 EPERM 会重试，只让第一次失败会被重试吞掉）
      if (aRenameCount >= 2) throw Object.assign(new Error('EPERM rollback on a'), { code: 'EPERM' });
    }
    return origRename.call(this, src, dst);
  };
  let failRes;
  try {
    const [fc, fr] = await post('/flow/code/revert', { action: 'rewind', id: s1.id, turn: 1, expectUpd: d1.upd });
    failRes = [fc, fr];
  } finally {
    fsp.rename = origRename;
  }
  assert.equal(failRes[0], 500);
  assert.match(failRes[1].error, /EPERM on b/);
  assert.equal(failRes[1].rollback.ok, false);
  assert.equal(failRes[1].rollback.failed[0].path, 'a.txt');
  assert.equal(failRes[1].undo?.files, 1, '回滚失败必须保留 undo 供用户找回');
  assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'a0\n');
  assert.equal(fs.readFileSync(path.join(repo, 'b.txt'), 'utf8'), 'b1\n');

  // 现在点 rewind-undo 把没回滚成功的 a.txt 找回成 a1
  const [, dAfterFail] = await get('/flow/code/session', { id: s1.id });
  assert.equal(dAfterFail.turns.length, 1, '失败后对话未截');
  assert.equal(dAfterFail.undo?.files, 1);
  const [uc, ur] = await post('/flow/code/revert', { action: 'rewind-undo', id: s1.id, expectUpd: dAfterFail.upd });
  assert.equal(uc, 200, ur.error);
  assert.deepEqual(ur.restoredFiles, [{ path: 'a.txt', action: 'restored' }]);
  assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'a1\n');
  assert.equal(ur.session.undo, undefined);

  // 7a-2. 本机会话保存失败时，已写盘文件自动从存底回滚且对话不截
  const [, dPreSaveFail] = await get('/flow/code/session', { id: s1.id });
  failNextSessionSave = true;
  const saveFailRes = await post('/flow/code/revert', { action: 'rewind', id: s1.id, turn: 1, expectUpd: dPreSaveFail.upd });
  failNextSessionSave = false;
  assert.equal(saveFailRes[0], 500);
  assert.equal(saveFailRes[1].rollback?.ok, true);
  assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'a1\n', '会话保存失败后 a.txt 自动回到动手前');
  assert.equal(fs.readFileSync(path.join(repo, 'b.txt'), 'utf8'), 'b1\n', '会话保存失败后 b.txt 自动回到动手前');
  assert.equal((await get('/flow/code/session', { id: s1.id }))[1].turns.length, 1, '会话保存失败对话不截');

  // 7b. 存底引用切换失败 → 回 200 ok + 明确提示 + refRetry，且临时引用仍在可继续找回
  const origPromote = codeView.promoteUndoRef;
  // 替换 codeView.promoteUndoRef 模拟 update-ref 失败
  codeView.promoteUndoRef = async () => { throw new Error('lock ref failed'); };
  let refWarnRes;
  try {
    const [, dPre] = await get('/flow/code/session', { id: s1.id });
    refWarnRes = await post('/flow/code/revert', { action: 'rewind', id: s1.id, turn: 1, expectUpd: dPre.upd });
  } finally {
    codeView.promoteUndoRef = origPromote;
  }
  assert.equal(refWarnRes[0], 200);
  assert.equal(refWarnRes[1].ok, true);
  assert.equal(refWarnRes[1].refFinalizeFailed, true);
  assert.match(refWarnRes[1].warning, /已经撤回完成，存底引用整理失败/);
  assert.ok(refWarnRes[1].refRetry?.tempTag);
  assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'a0\n');
  assert.equal(fs.readFileSync(path.join(repo, 'b.txt'), 'utf8'), 'b0\n');

  // 7c. 同一 expectUpd 的两个请求在目录锁排队：第二个必须 409，不会误用新状态
  const [, dLock] = await get('/flow/code/session', { id: s1.id });
  let releaseHold;
  const holdReady = new Promise((r) => { releaseHold = r; });
  let enteredHold;
  const holdStarted = new Promise((r) => { enteredHold = r; });
  const holder = codeView.withDirLock(repo, async () => {
    enteredHold();
    await holdReady;
  });
  await holdStarted;
  // 记下进目录锁排队的请求：一个 rewind-undo、一个 rewind 都排进锁之后才放行
  const origWithDirLock = codeView.withDirLock;
  let queuedOnRepo = 0;
  codeView.withDirLock = function (rootOrKey, ...rest) {
    if (rootOrKey === repo) queuedOnRepo++;
    return origWithDirLock.call(this, rootOrKey, ...rest);
  };
  let r1Out;
  let r2Out;
  try {
    const pReq1 = post('/flow/code/revert', { action: 'rewind-undo', id: s1.id, expectUpd: dLock.upd });
    const q1End = Date.now() + 5000;
    while (queuedOnRepo < 1 && Date.now() < q1End) await delay(5);
    assert.equal(queuedOnRepo, 1, '第一个请求（rewind-undo）已排进目录锁');
    const pReq2 = post('/flow/code/revert', { action: 'rewind', id: s1.id, turn: 1, expectUpd: dLock.upd });
    const q2End = Date.now() + 5000;
    while (queuedOnRepo < 2 && Date.now() < q2End) await delay(5);
    assert.equal(queuedOnRepo, 2, '第二个请求（rewind）也已排进目录锁');
    releaseHold();
    await holder;
    [r1Out, r2Out] = await Promise.all([pReq1, pReq2]);
  } finally {
    codeView.withDirLock = origWithDirLock;
    releaseHold();
  }
  assert.equal(r1Out[0], 200);
  assert.equal(r2Out[0], 409, '排队进入目录锁后重查 expectUpd，第二个请求必须 409');
  assert.match(r2Out[1].error, /会话已有新内容/);

  // 7d. 缺少归属字段的旧 undo 不许自动恢复（复审 L）
  const sessFile = path.join(conf, 'flow', 'code-sessions', s1.id + '.json');
  const rawJson = JSON.parse(fs.readFileSync(sessFile, 'utf8'));
  rawJson.undo = { at: Date.now(), commit: git(repo, 'rev-parse', 'HEAD'), files: ['a.txt'], after: { 'a.txt': { type: 'file', oid: git(repo, 'hash-object', '--no-filters', 'a.txt') } } };
  fs.writeFileSync(sessFile, JSON.stringify(rawJson));
  // 重启加载后调 rewind-undo 必须 409
  const cs2 = createCodeSession({ HOME: home, CONF_DIR: conf, local: { env: {}, dirs: () => [repo, repo2] }, bins: { claude: fakeBin } });
  t.after(() => cs2.close());
  const [lc, lr] = await cs2.handle('/flow/code/revert', 'POST', new URLSearchParams(), async () => ({ action: 'rewind-undo', id: s1.id }), 'console');
  assert.equal(lc, 409);
  assert.match(lr.error, /归属/);

  // 7e. 换目录时清掉 undo
  const [adc, adr] = await cs2.handle('/flow/code/session', 'POST', new URLSearchParams(), async () => ({ action: 'add-dir', id: s1.id, cwd: repo2 }), 'console');
  assert.equal(adc, 200, adr.error);
  const [, dMoved] = await cs2.handle('/flow/code/session', 'GET', new URLSearchParams({ id: s1.id }), async () => ({}), 'console');
  assert.equal(dMoved.undo, undefined, '换目录后清掉 undo');

  // 7f. 手机请求带 overwrite 拒绝 403
  assert.equal(phoneAccess.bodyOK('/flow/code/revert', { action: 'rewind', id: s1.id, turn: 1, overwrite: ['a.txt'] }), false);
  assert.equal(phoneAccess.bodyOK('/flow/code/revert', { action: 'rewind-check', id: s1.id, expectUpd: 1 }), true);
  assert.equal(phoneAccess.bodyOK('/flow/code/revert', { action: 'rewind-undo', id: s1.id, expectUpd: 1 }), true);
  assert.equal(phoneAccess.level('POST', '/flow/code/revert', 'rewind-check'), 'act');
  assert.equal(phoneAccess.level('POST', '/flow/code/revert', 'rewind-abandon'), 'pc');

  // 7g. 目录锁释放后，延迟任务不能继承旧持锁实例绕过串行保护（复审第四节 #2）
  const seq = [];
  let delayedPromise;
  await codeView.withDirLock(repo, async () => {
    seq.push('lock1');
    delayedPromise = new Promise((resolve) => {
      const tmr = setTimeout(() => {
        codeView.withDirLock(repo, async () => {
          seq.push('delayed');
        }).then(resolve);
      }, 20);
      tmr.unref?.();
    });
  });
  let rel2;
  const gate2 = new Promise((r) => { rel2 = r; });
  const lock2 = codeView.withDirLock(repo, async () => {
    seq.push('lock2-enter');
    await gate2;
    seq.push('lock2-exit');
  });
  // 等待 delayed 定时器触发并进入排队（不能越过 lock2）
  const waitEnd = Date.now() + 500;
  while (Date.now() < waitEnd && seq.length < 2) await delay(5);
  // 稍后再释放 lock2
  let tickDone = false;
  setTimeout(() => { tickDone = true; }, 40);
  while (!tickDone) await delay(5);
  assert.deepEqual(seq, ['lock1', 'lock2-enter'], '延迟任务不能在 lock2 持锁期间越权进入');
  rel2();
  await Promise.all([lock2, delayedPromise]);
  assert.deepEqual(seq, ['lock1', 'lock2-enter', 'lock2-exit', 'delayed']);
});

// ----------------------------------------------------------------------------
// 8. 节点：丢包 → 结果未知 → 核对（完成/没做/混合/离线）、畸形回包、锁全部动作、放弃、老节点
// ----------------------------------------------------------------------------
test('节点安全撤回：丢包进结果未知、核对四种结局、畸形回包拦截、结果未知全锁、放弃记录与老节点降级', async (t) => {
  const h = makeControlPlane(t);
  initRepo(h.proj, { 'a.txt': 'a0\n', 'b.txt': 'b0\n' });
  await h.registerNode('worker', { extra: { codeSnapshot: true, codeSafeRewind2: true, codeTerminal: true } });
  // 老节点仅报第一版 codeSafeRewind: true（无 codeSafeRewind2）
  await h.registerNode('v1node', { extra: { codeSnapshot: true, codeSafeRewind: true } });

  const A = 'a'.repeat(40), B = 'b'.repeat(40), C = 'c'.repeat(40), U = 'd'.repeat(40);
  const oidA1 = '1'.repeat(40), oidA0 = '2'.repeat(40), oidB1 = '3'.repeat(40), oidB0 = '4'.repeat(40);
  const stA1 = { type: 'file', oid: oidA1 }, stA0 = { type: 'file', oid: oidA0 };
  const stB1 = { type: 'file', oid: oidB1 }, stB0 = { type: 'file', oid: oidB0 };

  async function seedNodeSession(nodeName, text = '改文件') {
    const [, s] = await h.post('/flow/code/session', { action: 'send', env: 'node:' + nodeName, project: 'demo', executor: 'claude', text });
    const p1 = await h.nodePost(nodeName, 'poll', { running: [] });
    await h.nodePost(nodeName, 'result', {
      kind: 'code', sessionId: s.id, turnN: 1, seq: p1.codeTurns[0].seq, status: 'completed', sid: 'sid-node-1',
      snap: { isGit: true, base: A, start: B, end: C },
      changedFiles: [{ st: 'M', path: 'a.txt', add: 1, del: 1, bin: false }, { st: 'M', path: 'b.txt', add: 1, del: 1, bin: false }],
    });
    return s.id;
  }

  // 8a. 老节点（只有 codeSafeRewind）预览 canRevert:false、执行 revertFiles:true 拒 501 且绝不调 restore、revertFiles:false 只退对话
  const v1Sid = await seedNodeSession('v1node');
  const [v1pc, v1p] = await h.get('/flow/code/rewind-preview', { id: v1Sid, turn: '1' });
  assert.equal(v1pc, 200);
  assert.equal(v1p.canRevert, false);
  assert.match(v1p.hint, /节点版本旧/);
  const [v1rc, v1r] = await h.post('/flow/code/revert', { action: 'rewind', id: v1Sid, turn: 1, revertFiles: true });
  assert.equal(v1rc, 501);
  assert.equal(v1r.code, 'NODE_SAFE_REWIND_UNSUPPORTED');
  const v1Poll = await h.nodePost('v1node', 'poll', { running: [] });
  assert.equal(v1Poll.codeReads, undefined, '绝不向老节点发 restore');
  const v1dReq = h.post('/flow/code/revert', { action: 'rewind', id: v1Sid, turn: 1, revertFiles: false });
  const v1Clean = await pollCodeRead(h, 'v1node');
  assert.equal(v1Clean.kind, 'refs-clean', '只退对话时最多清引用，绝不调 restore');
  await h.nodePost('v1node', 'code-read', { id: v1Clean.id, ok: true, data: { ok: true, removed: 2 } });
  const [v1dc, v1dr] = await v1dReq;
  assert.equal(v1dc, 200);
  assert.equal(v1dr.session.turns.length, 0);

  // 8b. 畸形回包（缺字段、计划外路径、41 位提交号）全部进入结果未知
  const badReplies = [
    { name: '空对象', data: {} },
    { name: '41 位提交号', data: { ok: true, action: 'rewind-apply', undoCommit: U + 'a', tempTag: 'undo-tmp-1', realCwd: h.proj, files: [], kept: [] } },
    { name: '计划外路径', data: { ok: true, action: 'rewind-apply', undoCommit: U, tempTag: 'undo-tmp-1', realCwd: h.proj, files: [{ path: 'evil.txt', action: 'restored', beforeState: stA1, afterState: stA0 }], kept: [] } },
    { name: '漏报计划项', data: { ok: true, action: 'rewind-apply', undoCommit: U, tempTag: 'undo-tmp-1', realCwd: h.proj, files: [], kept: [] } },
  ];
  for (const br of badReplies) {
    const sid = await seedNodeSession('worker');
    const req = h.post('/flow/code/revert', { action: 'rewind', id: sid, turn: 1 });
    const rPrep = await pollCodeRead(h, 'worker');
    assert.equal(rPrep.kind, 'rewind-prepare');
    await h.nodePost('worker', 'code-read', {
      id: rPrep.id, ok: true,
      data: { ok: true, action: 'rewind-prepare', realCwd: h.proj, targetCommit: B, undoCommit: U, tempTag: 'undo-tmp-bad', items: [{ path: 'a.txt', expectedState: stA1, targetState: stA0 }], kept: [] },
    });
    const rApp = await pollCodeRead(h, 'worker');
    assert.equal(rApp.kind, 'rewind-apply');
    await h.nodePost('worker', 'code-read', { id: rApp.id, ok: true, data: br.data });
    const [bc, body] = await req;
    assert.equal(bc, 502, br.name);
    assert.equal(body.code, 'REWIND_RESULT_UNKNOWN', br.name);
    assert.ok(body.pendingRewind, br.name);
    // 放弃以便清理
    const [ac] = await h.post('/flow/code/revert', { action: 'rewind-abandon', id: sid, confirm: true });
    assert.equal(ac, 200);
  }

  // 8c. 结果未知期间锁住全部危险动作（含删会话、开节点终端、补回终端对话、自动精简）+ 核对四种结局
  const sidMain = await seedNodeSession('worker');
  const reqApply = h.post('/flow/code/revert', { action: 'rewind', id: sidMain, turn: 1 });
  const rp = await pollCodeRead(h, 'worker');
  await h.nodePost('worker', 'code-read', {
    id: rp.id, ok: true,
    data: {
      ok: true, action: 'rewind-prepare', realCwd: h.proj, targetCommit: B, undoCommit: U, tempTag: 'undo-tmp-m1',
      items: [
        { path: 'a.txt', expectedState: stA1, targetState: stA0 },
        { path: 'b.txt', expectedState: stB1, targetState: stB0 },
      ],
      kept: [],
    },
  });
  const ra = await pollCodeRead(h, 'worker');
  // 模拟畸形回包触发结果未知（等同丢包）
  await h.nodePost('worker', 'code-read', { id: ra.id, ok: true, data: {} });
  const [uc1, ur1] = await reqApply;
  assert.equal(uc1, 502);
  assert.equal(ur1.code, 'REWIND_RESULT_UNKNOWN');

  // 控制面重启后依然保持锁定
  await h.restartCs();
  const [, dLocked] = await h.get('/flow/code/session', { id: sidMain });
  assert.equal(dLocked.pendingRewind?.status, 'unknown');
  assert.equal(dLocked.terminal, false);

  // 全部 11 类动作均被拦 409 REWIND_PENDING
  for (const [route, body] of [
    ['/flow/code/session', { action: 'send', id: sidMain, text: 'hi' }],
    ['/flow/code/revert', { action: 'rewind', id: sidMain, turn: 1 }],
    ['/flow/code/revert', { action: 'edit-restart', id: sidMain, turn: 1, text: 'edit' }],
    ['/flow/code/revert', { action: 'rewind-undo', id: sidMain }],
    ['/flow/code/revert', { action: 'revert-turn', id: sidMain, turn: 1 }],
    ['/flow/code/revert', { action: 'revert-file', id: sidMain, path: 'a.txt', turn: 1 }],
    ['/flow/code/session', { action: 'add-dir', id: sidMain, project: 'other' }],
    ['/flow/code/session', { action: 'fork', id: sidMain, turn: 1 }],
    ['/flow/code/session', { action: 'delete', id: sidMain }],
    ['/flow/code/session', { action: 'terminal', id: sidMain }],
    ['/flow/code/session', { action: 'terminal-import', id: sidMain }],
  ]) {
    const [sc, sr] = await h.post(route, body);
    assert.equal(sc, 409, `${body.action} 应被拦 409`);
    assert.equal(sr.code, 'REWIND_PENDING', body.action);
  }
  // 自动精简（超过 200 个会话时）：尽管 sidMain 的 upd 最旧，带 pendingRewind 仍跳过不被精简
  const lockedSess = h.cs._t.sessions.get(sidMain);
  lockedSess.upd = 1;
  for (let i = 0; i < 205; i++) {
    const did = `csdummy${String(i).padStart(8, '0')}`;
    h.cs._t.sessions.set(did, { id: did, cwd: h.proj, upd: 1000 + i, running: false, pinned: false, turns: [], msgs: [] });
  }
  h.cs._t.pruneOldSessions('other-id');
  assert.ok(h.cs._t.sessions.has(sidMain), '带 pendingRewind 的会话绝不能被自动精简');
  for (let i = 0; i < 205; i++) h.cs._t.sessions.delete(`csdummy${String(i).padStart(8, '0')}`);
  const [, dStillThere] = await h.get('/flow/code/session', { id: sidMain });
  assert.equal(dStillThere.id, sidMain);

  // 节点不在线（租约过期）→ 核对返回 503「节点不在线，上线后再点核对」，锁不解
  h.advance(120_000);
  const [offC, offR] = await h.post('/flow/code/revert', { action: 'rewind-check', id: sidMain }, 'phone');
  assert.equal(offC, 503);
  assert.match(offR.error, /节点不在线，上线后再点核对/);
  const [, dStillLocked] = await h.get('/flow/code/session', { id: sidMain });
  assert.ok(dStillLocked.pendingRewind, '节点不在线不能解锁');

  // 节点重新上线（重发 hello，验证普通进行中 codeRead 不会被重连误杀）
  await h.nodePost('worker', 'hello', {
    node: 'worker', version: 'v22.0.0', platform: process.platform, concurrency: 2, requiresApproval: false,
    codeSession: true, codeSnapshot: true, codeSafeRewind2: true, codeTerminal: true,
    executors: [{ id: 'claude' }, { id: 'codex' }],
    projects: [{ id: 'demo', label: 'Demo', path: h.proj }, { id: 'other', label: 'Other', path: h.proj2 }],
  });

  // 核对结局 2（手机也能点！）：全部等于计划时状态 → not_applied，会话照旧
  const chkNotReq = h.post('/flow/code/revert', { action: 'rewind-check', id: sidMain }, 'phone');
  const ri1 = await pollCodeRead(h, 'worker');
  assert.equal(ri1.kind, 'rewind-inspect');
  await h.nodePost('worker', 'code-read', {
    id: ri1.id, ok: true,
    data: { ok: true, action: 'rewind-inspect', realCwd: h.proj, states: { 'a.txt': stA1, 'b.txt': stB1 } },
  });
  const rDisc = await pollCodeRead(h, 'worker');
  assert.equal(rDisc.kind, 'rewind-ref-discard');
  await h.nodePost('worker', 'code-read', { id: rDisc.id, ok: true, data: { ok: true } });
  const [cNot, rNot] = await chkNotReq;
  assert.equal(cNot, 200);
  assert.equal(rNot.outcome, 'not_applied');
  assert.equal(rNot.session.turns.length, 1, '当作没做，对话不截');
  assert.equal(rNot.session.pendingRewind, undefined);

  // 核对结局 1：全部等于目标 → applied（截记录、记 undo）
  const sidApplied = await seedNodeSession('worker');
  const req2 = h.post('/flow/code/revert', { action: 'rewind', id: sidApplied, turn: 1 });
  const rp2 = await pollCodeRead(h, 'worker');
  await h.nodePost('worker', 'code-read', {
    id: rp2.id, ok: true,
    data: { ok: true, action: 'rewind-prepare', realCwd: h.proj, targetCommit: B, undoCommit: U, tempTag: 'undo-tmp-a1', items: [{ path: 'a.txt', expectedState: stA1, targetState: stA0 }], kept: [] },
  });
  const ra2 = await pollCodeRead(h, 'worker');
  await h.nodePost('worker', 'code-read', { id: ra2.id, ok: true, data: {} });
  await req2;
  const chkAppReq = h.post('/flow/code/revert', { action: 'rewind-check', id: sidApplied });
  const ri2 = await pollCodeRead(h, 'worker');
  await h.nodePost('worker', 'code-read', { id: ri2.id, ok: true, data: { ok: true, action: 'rewind-inspect', realCwd: h.proj, states: { 'a.txt': stA0 } } });
  const rProm2 = await pollCodeRead(h, 'worker');
  assert.equal(rProm2.kind, 'rewind-ref-promote');
  await h.nodePost('worker', 'code-read', { id: rProm2.id, ok: true, data: { ok: true } });
  const rClean2 = await pollCodeRead(h, 'worker');
  assert.equal(rClean2.kind, 'refs-clean');
  await h.nodePost('worker', 'code-read', { id: rClean2.id, ok: true, data: { ok: true, removed: 2 } });
  const [cApp, rAppOut] = await chkAppReq;
  assert.equal(cApp, 200);
  assert.equal(rAppOut.outcome, 'applied');
  assert.equal(rAppOut.session.turns.length, 0);
  assert.equal(rAppOut.undo?.files, 1);

  // 找回时节点返回空 files + 空 kept（漏报待恢复文件）→ 502 且不清空 undo（复审 M）
  const badUndoReq = h.post('/flow/code/revert', { action: 'rewind-undo', id: sidApplied });
  const ruBad = await pollCodeRead(h, 'worker');
  assert.equal(ruBad.kind, 'rewind-undo');
  await h.nodePost('worker', 'code-read', {
    id: ruBad.id, ok: true,
    data: { ok: true, action: 'rewind-undo', realCwd: h.proj, files: [], kept: [] },
  });
  const [buC] = await badUndoReq;
  assert.equal(buC, 502, '漏报找回清单必须拒收 502');
  const [, dStillUndo] = await h.get('/flow/code/session', { id: sidApplied });
  assert.equal(dStillUndo.undo?.files, 1, '拒收坏找回回包后必须保留 undo');

  // 节点终端开着时按轮撤销照基线照常发给节点（负责人裁定第 2 条：revert-turn / revert-file 不加终端检查），
  // 节点回 409 冲突时冲突清单透传
  const sessForTerm = h.cs._t.sessions.get(sidMain);
  sessForTerm.nodeTerm = { sid: 'sid-node-1', offset: 0, opened: false, cmd: 'claude --resume sid-node-1', at: Date.now() };
  const termRtReq = h.post('/flow/code/revert', { action: 'revert-turn', id: sidMain, turn: 1 });
  const termRtRead = await pollCodeRead(h, 'worker');
  assert.equal(termRtRead.kind, 'revert-turn', '终端开着时 revert-turn 仍照基线发给节点');
  await h.nodePost('worker', 'code-read', { id: termRtRead.id, ok: false, status: 409, error: '有冲突', data: { conflicts: ['a.txt'], conflictsTotal: 1 } });
  const [termRtC, termRtOut] = await termRtReq;
  assert.equal(termRtC, 409);
  assert.deepEqual(termRtOut.conflicts, ['a.txt']);
  delete sessForTerm.nodeTerm;

  // 核对结局 3：混合（a 到目标，b 仍为原状）→ mixed，截记录、b 进 kept、只给 a 记 undo
  const sidMix = await seedNodeSession('worker');
  const req3 = h.post('/flow/code/revert', { action: 'rewind', id: sidMix, turn: 1 });
  const rp3 = await pollCodeRead(h, 'worker');
  await h.nodePost('worker', 'code-read', {
    id: rp3.id, ok: true,
    data: {
      ok: true, action: 'rewind-prepare', realCwd: h.proj, targetCommit: B, undoCommit: U, tempTag: 'undo-tmp-mix',
      items: [{ path: 'a.txt', expectedState: stA1, targetState: stA0 }, { path: 'b.txt', expectedState: stB1, targetState: stB0 }], kept: [],
    },
  });
  const ra3 = await pollCodeRead(h, 'worker');
  await h.nodePost('worker', 'code-read', { id: ra3.id, ok: true, data: {} });
  await req3;
  const chkMixReq = h.post('/flow/code/revert', { action: 'rewind-check', id: sidMix });
  const ri3 = await pollCodeRead(h, 'worker');
  await h.nodePost('worker', 'code-read', { id: ri3.id, ok: true, data: { ok: true, action: 'rewind-inspect', realCwd: h.proj, states: { 'a.txt': stA0, 'b.txt': stB1 } } });
  const rProm3 = await pollCodeRead(h, 'worker');
  await h.nodePost('worker', 'code-read', { id: rProm3.id, ok: true, data: { ok: true } });
  const rClean3 = await pollCodeRead(h, 'worker');
  await h.nodePost('worker', 'code-read', { id: rClean3.id, ok: true, data: { ok: true, removed: 2 } });
  const [cMix, rMix] = await chkMixReq;
  assert.equal(cMix, 200);
  assert.equal(rMix.outcome, 'mixed');
  assert.equal(rMix.session.turns.length, 0);
  assert.deepEqual(rMix.restoredFiles, [{ path: 'a.txt', action: 'restored' }]);
  assert.equal(rMix.kept.length, 1);
  assert.equal(rMix.kept[0].path, 'b.txt');
  assert.equal(rMix.undo?.files, 1);

  // 8d. 放弃记录：手机 403、不传 confirm 400、传 confirm:true 清进行中且对话不截
  const sidAb = await seedNodeSession('worker');
  const reqAb = h.post('/flow/code/revert', { action: 'rewind', id: sidAb, turn: 1 });
  const rpAb = await pollCodeRead(h, 'worker');
  await h.nodePost('worker', 'code-read', {
    id: rpAb.id, ok: true,
    data: { ok: true, action: 'rewind-prepare', realCwd: h.proj, targetCommit: B, undoCommit: U, tempTag: 'undo-tmp-ab', items: [{ path: 'a.txt', expectedState: stA1, targetState: stA0 }], kept: [] },
  });
  const raAb = await pollCodeRead(h, 'worker');
  await h.nodePost('worker', 'code-read', { id: raAb.id, ok: true, data: {} });
  await reqAb;
  const [abPhone] = await h.post('/flow/code/revert', { action: 'rewind-abandon', id: sidAb, confirm: true }, 'phone');
  assert.equal(abPhone, 403);
  const [abNoConf] = await h.post('/flow/code/revert', { action: 'rewind-abandon', id: sidAb });
  assert.equal(abNoConf, 400);
  const [abOk, abBody] = await h.post('/flow/code/revert', { action: 'rewind-abandon', id: sidAb, confirm: true });
  assert.equal(abOk, 200);
  assert.equal(abBody.abandoned, true);
  assert.match(abBody.notice, /节点上的文件可能已经退回/);
  assert.equal(abBody.session.turns.length, 1, '放弃记录后对话照旧不截');
  assert.equal(abBody.session.pendingRewind, undefined);
});

// ----------------------------------------------------------------------------
// 9. 节点端到端（真 git + 真实 createNodeCodeSessions）：含找回与中途回滚失败保留 undo
// ----------------------------------------------------------------------------
test('节点端到端（真 git）：无台账文件、撤回与找回、回滚失败后控制面保留 undo 找回成功', async (t) => {
  const h = makeControlPlane(t);
  initRepo(h.proj, { 'a.txt': 'a0\n', 'b.txt': 'b0\n', '.env.example': 'FOO=bar\n' });
  const nodeDir = path.join(h.root, 'node-dir');
  fs.mkdirSync(nodeDir, { recursive: true });
  await h.registerNode('worker', { extra: { codeSnapshot: true, codeSafeRewind2: true, codeTerminal: true } });

  const cfg = { enabled: true, isolation: 'off', name: 'worker', concurrency: 2, executors: {}, projects: [{ id: 'demo', path: h.proj }] };
  const runner = createNodeCodeSessions({ dir: nodeDir, owner: h.home, getConfig: () => cfg, post: async () => ({ ok: true }) });
  t.after(() => runner.stop());

  const sid = 'cs99999999-9999-4999-8999-999999999999';
  const base = await codeView.takeSnapshot(h.proj, sid, 'base');
  const t1s = await codeView.takeSnapshot(h.proj, sid, 't1-start', { parentCommit: base.commit });
  fs.writeFileSync(path.join(h.proj, 'a.txt'), 'a1\n');
  fs.writeFileSync(path.join(h.proj, 'b.txt'), 'b1\n');
  fs.writeFileSync(path.join(h.proj, '.env.example'), 'FOO=baz\n');
  const t1e = await codeView.takeSnapshot(h.proj, sid, 't1-end', { parentCommit: t1s.commit });

  // 在控制面建会话并直接完成第 1 轮
  const [, s] = await h.post('/flow/code/session', { action: 'send', env: 'node:worker', project: 'demo', executor: 'claude', text: '改两个文件' });
  // 用会话的真实 ID 重拍快照供节点使用
  const base2 = await codeView.takeSnapshot(h.proj, s.id, 'base', { parentCommit: base.commit });
  const p1 = await h.nodePost('worker', 'poll', { running: [] });
  await h.nodePost('worker', 'result', {
    kind: 'code', sessionId: s.id, turnN: 1, seq: p1.codeTurns[0].seq, status: 'completed', sid: 'sid-real',
    snap: { isGit: true, base: base2.commit, start: t1s.commit, end: t1e.commit },
    changedFiles: [{ st: 'M', path: 'a.txt', add: 1, del: 1, bin: false }, { st: 'M', path: 'b.txt', add: 1, del: 1, bin: false }],
  });

  // 自动驱动节点处理 codeReads
  let stopPump = false;
  const pumpStepMs = 10;
  const pump = (async () => {
    while (!stopPump) {
      const p = await h.nodePost('worker', 'poll', { running: [] });
      for (const req of p.codeReads || []) {
        const res = await runner.handleRead(req, cfg);
        await h.nodePost('worker', 'code-read', res);
      }
      await delay(pumpStepMs);
    }
  })();

  try {
    // 先模拟节点写第 2 个文件失败且回滚第 1 个失败 → 控制面应留 undo 供用户找回
    const origRename = fsp.rename;
    let aHit = 0;
    fsp.rename = async function (src, dst) {
      if (String(dst).endsWith(path.sep + 'b.txt')) throw Object.assign(new Error('node EPERM b'), { code: 'EPERM' });
      if (String(dst).endsWith(path.sep + 'a.txt')) {
        aHit++;
        // 回滚 a.txt 每次都失败（Windows 上 EPERM 会重试，只让第一次失败会被重试吞掉）
        if (aHit >= 2) throw Object.assign(new Error('node rollback EPERM a'), { code: 'EPERM' });
      }
      return origRename.call(this, src, dst);
    };
    let failNodeRes;
    try {
      failNodeRes = await h.post('/flow/code/revert', { action: 'rewind', id: s.id, turn: 1 });
    } finally {
      fsp.rename = origRename;
    }
    assert.equal(failNodeRes[0], 500);
    assert.equal(failNodeRes[1].rollback.ok, false);
    assert.equal(failNodeRes[1].undo?.files, 1);
    assert.equal(fs.existsSync(path.join(nodeDir, 'code-rewind-ops.json')), false, '节点不写任何台账文件');

    // 点 rewind-undo 找回节点上残留的 a.txt（此时 .env.example 也已被回滚，只剩 a.txt 未回滚）
    const [u1c, u1r] = await h.post('/flow/code/revert', { action: 'rewind-undo', id: s.id });
    assert.equal(u1c, 200, u1r.error);
    assert.deepEqual(u1r.restoredFiles, [{ path: 'a.txt', action: 'restored' }]);
    assert.equal(fs.readFileSync(path.join(h.proj, 'a.txt'), 'utf8'), 'a1\n');
    assert.equal(fs.readFileSync(path.join(h.proj, '.env.example'), 'utf8'), 'FOO=baz\n');

    // 正常撤回（含无敏感内容的 .env.example，不因路径过滤导致 502 锁死）+ 找回完整闭环
    const [okC, okR] = await h.post('/flow/code/revert', { action: 'rewind', id: s.id, turn: 1 });
    assert.equal(okC, 200, okR.error);
    assert.equal(fs.readFileSync(path.join(h.proj, 'a.txt'), 'utf8'), 'a0\n');
    assert.equal(fs.readFileSync(path.join(h.proj, 'b.txt'), 'utf8'), 'b0\n');
    assert.equal(fs.readFileSync(path.join(h.proj, '.env.example'), 'utf8'), 'FOO=bar\n');
    assert.equal(okR.undo?.files, 3);

    // 改 b.txt 后点找回：a.txt 与 .env.example 恢复，b.txt 进 kept
    fs.writeFileSync(path.join(h.proj, 'b.txt'), 'b-user-new\n');
    const [u2c, u2r] = await h.post('/flow/code/revert', { action: 'rewind-undo', id: s.id });
    assert.equal(u2c, 200, u2r.error);
    assert.deepEqual(u2r.restoredFiles.map((x) => x.path).sort(), ['.env.example', 'a.txt']);
    assert.equal(u2r.kept.length, 1);
    assert.equal(u2r.kept[0].path, 'b.txt');
    assert.equal(fs.readFileSync(path.join(h.proj, 'a.txt'), 'utf8'), 'a1\n');
    assert.equal(fs.readFileSync(path.join(h.proj, '.env.example'), 'utf8'), 'FOO=baz\n');
    assert.equal(fs.readFileSync(path.join(h.proj, 'b.txt'), 'utf8'), 'b-user-new\n');
  } finally {
    stopPump = true;
    await pump;
  }
});

// ----------------------------------------------------------------------------
// 10. revertTurn 与基线对照 + 多冲突（501 条截断带 conflictsTotal）
// ----------------------------------------------------------------------------
test('revertTurn 函数签名与成功返回逐字段同基线，501 个冲突收齐并带 conflictsTotal', async (t) => {
  assert.equal(codeView.revertTurn.length, 3);
  const repo = mkTemp(t, 'vpsc-rt-');
  const initFiles = {};
  for (let i = 0; i < 501; i++) initFiles[`f${String(i).padStart(3, '0')}.txt`] = `line1-${i}\n`;
  initRepo(repo, initFiles);
  const sid = 'cs77777777-7777-4777-8777-777777777777';
  const base = await codeView.takeSnapshot(repo, sid, 'base');
  const t1s = await codeView.takeSnapshot(repo, sid, 't1-start', { parentCommit: base.commit });
  for (let i = 0; i < 501; i++) fs.writeFileSync(path.join(repo, `f${String(i).padStart(3, '0')}.txt`), `turn1-${i}\n`);
  const t1e = await codeView.takeSnapshot(repo, sid, 't1-end', { parentCommit: t1s.commit });
  // 全部 501 个文件再被外部改同一行造成冲突
  for (let i = 0; i < 501; i++) fs.writeFileSync(path.join(repo, `f${String(i).padStart(3, '0')}.txt`), `conflict-${i}\n`);

  const sess = { id: sid, baseCommit: base.commit, turns: [{ n: 1, startCommit: t1s.commit, endCommit: t1e.commit }] };
  await assert.rejects(
    () => codeView.revertTurn(repo, sess, 1),
    (err) => {
      assert.equal(err.status, 409);
      assert.equal(err.conflicts.length, 500);
      assert.equal(err.conflictsTotal, 501);
      assert.match(err.message, /等 501 个/);
      return true;
    },
  );
  // 任何文件都没被改
  assert.equal(fs.readFileSync(path.join(repo, 'f000.txt'), 'utf8'), 'conflict-0\n');

  // 成功对照：restored / deleted / unchanged / reverse-applied 字段逐一与基线一致
  const repoOk = mkTemp(t, 'vpsc-rt-ok-');
  initRepo(repoOk, { 'a.txt': 'line1\nline2\nline3\nline4\nline5\nline6\n', 'b.txt': 'b0\n', 'u.txt': 'u0\n' });
  const ob = await codeView.takeSnapshot(repoOk, sid, 'base');
  const os1 = await codeView.takeSnapshot(repoOk, sid, 't1-start', { parentCommit: ob.commit });
  fs.writeFileSync(path.join(repoOk, 'a.txt'), 'line1-t1\nline2\nline3\nline4\nline5\nline6\n');
  fs.writeFileSync(path.join(repoOk, 'b.txt'), 'b1\n');
  fs.writeFileSync(path.join(repoOk, 'u.txt'), 'u1\n');
  fs.writeFileSync(path.join(repoOk, 'new.txt'), 'n1\n');
  const oe1 = await codeView.takeSnapshot(repoOk, sid, 't1-end', { parentCommit: os1.commit });
  // a.txt 末尾外部加一行（可反向打补丁），u.txt 已经回到起点（unchanged）
  fs.writeFileSync(path.join(repoOk, 'a.txt'), 'line1-t1\nline2\nline3\nline4\nline5\nline6-ext\n');
  fs.writeFileSync(path.join(repoOk, 'u.txt'), 'u0\n');
  const okRes = await codeView.revertTurn(repoOk, { id: sid, baseCommit: ob.commit, turns: [{ n: 1, startCommit: os1.commit, endCommit: oe1.commit }] }, 1);
  assert.deepEqual(Object.keys(okRes).sort(), ['files', 'ok', 'turn']);
  assert.equal(okRes.ok, true);
  assert.equal(okRes.turn, 1);
  const byPath = Object.fromEntries(okRes.files.map((f) => [f.path, f.action]));
  assert.deepEqual(byPath, { 'a.txt': 'reverse-applied', 'b.txt': 'restored', 'new.txt': 'deleted', 'u.txt': 'unchanged' });
});

// ----------------------------------------------------------------------------
// 10b. overwrite 勾选覆盖 / edit-restart / 分叉清 undo / 超 5000 上限落盘前拒绝 / 节点重连不误杀普通 codeRead
// ----------------------------------------------------------------------------
test('overwrite 强行退回、edit-restart 走安全撤回、分叉清 undo、超 5000 上限拒写、节点重连不误杀普通读取', async (t) => {
  const root = mkTemp(t, 'vpsc-s10b-');
  const home = path.join(root, 'home');
  const conf = path.join(root, 'conf');
  const repo = path.join(home, 'repo');
  for (const d of [home, conf, repo]) fs.mkdirSync(d, { recursive: true });
  initRepo(repo, { 'a.txt': 'a0\n', 'b.txt': 'b0\n', 'c.txt': 'c0\n' });
  const fakeBin = makeFakeClaude(root, `
if (p.includes('第一轮')) {
  fs.writeFileSync(path.join(process.cwd(), 'a.txt'), 'a1\\n');
  fs.writeFileSync(path.join(process.cwd(), 'b.txt'), 'b1\\n');
  fs.writeFileSync(path.join(process.cwd(), 'c.txt'), 'c1\\n');
}
if (p.includes('编辑后重来')) {
  fs.writeFileSync(path.join(process.cwd(), 'd.txt'), 'd-new\\n');
}
`);
  const cs = createCodeSession({ HOME: home, CONF_DIR: conf, local: { env: {}, dirs: () => [repo] }, bins: { claude: fakeBin } });
  t.after(() => cs.close());
  const get = (p, q = {}) => cs.handle(p, 'GET', new URLSearchParams(q), async () => ({}), 'console');
  const post = (p, b = {}, source = 'console') => cs.handle(p, 'POST', new URLSearchParams(), async () => b, source);

  const [, s] = await post('/flow/code/session', { action: 'send', executor: 'claude', cwd: repo, text: '第一轮' });
  const d1 = await waitIdle(get, s.id, 1);

  // 外部改 b.txt 和 c.txt（都成冲突），a.txt 未动
  fs.writeFileSync(path.join(repo, 'b.txt'), 'b-ext\n');
  fs.writeFileSync(path.join(repo, 'c.txt'), 'c-ext\n');

  // 手机传 overwrite 被拒 403
  const [phc] = await post('/flow/code/revert', { action: 'rewind', id: s.id, turn: 1, overwrite: ['b.txt'] }, 'phone');
  assert.equal(phc, 403);

  // edit-restart 只勾选 overwrite:['b.txt', 'a.txt', 'not-in-plan.txt']：a 和 b 退回，c 留着不动，not-in-plan 不报错
  const [ec, er] = await post('/flow/code/revert', {
    action: 'edit-restart', id: s.id, turn: 1, text: '编辑后重来', overwrite: ['b.txt', 'a.txt', 'not-in-plan.txt'], expectUpd: d1.upd,
  });
  assert.equal(ec, 200, er.error);
  const d2 = await waitIdle(get, s.id, 1);
  assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'a0\n');
  assert.equal(fs.readFileSync(path.join(repo, 'b.txt'), 'utf8'), 'b0\n');
  assert.equal(fs.readFileSync(path.join(repo, 'c.txt'), 'utf8'), 'c-ext\n');
  assert.equal(er.kept.length, 1);
  assert.equal(er.kept[0].path, 'c.txt');
  assert.equal(d2.undo?.files, 2);

  // 分叉时新会话清掉 undo
  const [fc, fr] = await post('/flow/code/session', { action: 'fork', id: s.id, turn: 1 });
  assert.equal(fc, 200, fr.error);
  assert.equal(fr.undo, undefined, '分叉新会话不能继承原会话 undo');

  // 清单超过 5000 个文件在落盘前 400 拒绝
  const fakeItems = Array.from({ length: 5001 }, (_, i) => ({
    path: `f${i}.txt`,
    expectedState: { type: 'file', oid: '1'.repeat(40) },
    targetState: { type: 'absent', oid: '' },
  }));
  await assert.rejects(
    () => codeView.applyPreparedRewind(repo, { undoCommit: 'a'.repeat(40), realCwd: repo, items: fakeItems }),
    (err) => err && err.status === 400,
  );

  // 节点重连（重新发 hello）不会误杀已发出的普通 codeRead
  const h = makeControlPlane(t);
  await h.registerNode('n1', { extra: { codeSnapshot: true, codeSafeRewind2: true } });
  const pendingRead = h.nodes.codeRead('n1', { kind: 'files', project: 'demo', sessionId: 'cs11111111' }, 5000);
  const got = await pollCodeRead(h, 'n1');
  await h.nodePost('n1', 'hello', {
    node: 'n1', version: 'v22.0.0', platform: process.platform, concurrency: 2, requiresApproval: false,
    codeSession: true, codeSnapshot: true, codeSafeRewind2: true,
    executors: [{ id: 'claude' }], projects: [{ id: 'demo', label: 'Demo', path: h.proj }],
  });
  await h.nodePost('n1', 'code-read', { id: got.id, ok: true, data: { files: [] } });
  const readResult = await pendingRead;
  assert.deepEqual(readResult, { files: [] });
});

// ----------------------------------------------------------------------------
// 11. 性能：30 轮 × 300 文件真 git 仓库预览 < 3s 且 git 进程数 <= 2 * 30 + 10
// ----------------------------------------------------------------------------
test('性能：30 轮 × 300 文件真 git 仓库预览在 3 秒内且 git 进程数不超过 2 × 轮数 + 10', async (t) => {
  const repo = mkTemp(t, 'vpsc-perf-');
  const N_FILES = 300;
  const N_TURNS = 30;
  const files = {};
  for (let i = 0; i < N_FILES; i++) {
    files[`src/f${String(i).padStart(3, '0')}.js`] = `// file ${i}\nexport const v = 0;\n`;
  }
  initRepo(repo, files);
  const sid = 'cs88888888-8888-4888-8888-888888888888';

  // 用纯 git object plumbing 构造 30 个真实轮次快照（每轮修改 10 个文件，30 轮覆盖全部 300 文件）
  const baseCommit = git(repo, 'rev-parse', 'HEAD');
  const turns = [];
  let prevCommit = baseCommit;
  const tmpIdx = path.join(repo, '.git', 'vpsc-perf-idx');
  fs.copyFileSync(path.join(repo, '.git', 'index'), tmpIdx);
  const idxEnv = { ...process.env, GIT_INDEX_FILE: tmpIdx };
  const gitIdx = (...args) => cp.execFileSync('git', args, { cwd: repo, env: idxEnv, windowsHide: true }).toString('utf8').trim();
  try {
    for (let turn = 1; turn <= N_TURNS; turn++) {
      // 刻意为每轮生成独立的 startCommit（与上一轮 endCommit 提交号不同），验证最坏情况仍 <= 2 * 轮数 + 10
      const startTree = gitIdx('write-tree');
      const startCommit = gitIdx('commit-tree', startTree, '-p', prevCommit, '-m', `t${turn}-start`);
      const lines = [];
      for (let j = 0; j < 10; j++) {
        const idx = (turn - 1) * 10 + j;
        const rel = `src/f${String(idx).padStart(3, '0')}.js`;
        const content = `// file ${idx}\nexport const v = ${turn};\n`;
        fs.writeFileSync(path.join(repo, rel), content);
        const oid = cp.execFileSync('git', ['hash-object', '--no-filters', '-w', '--stdin'], { cwd: repo, input: content, windowsHide: true }).toString('utf8').trim();
        lines.push(`100644 ${oid}\t${rel}`);
      }
      cp.execFileSync('git', ['update-index', '-z', '--index-info'], { cwd: repo, env: idxEnv, input: lines.join('\0') + '\0', windowsHide: true });
      const tree = gitIdx('write-tree');
      const endCommit = gitIdx('commit-tree', tree, '-p', startCommit, '-m', `t${turn}-end`);
      turns.push({ n: turn, startCommit, endCommit });
      prevCommit = endCommit;
    }
  } finally {
    fs.rmSync(tmpIdx, { force: true });
  }

  // 额外制造 5 个外部冲突修改
  for (let i = 0; i < 5; i++) {
    fs.writeFileSync(path.join(repo, `src/f${String(i).padStart(3, '0')}.js`), `// file ${i}\nexport const v = 'ext';\n`);
  }

  let gitSpawns = 0;
  const t0 = Date.now();
  const prev = await codeView.previewRewind(repo, { id: sid, baseCommit, turns }, 1, {
    onGitSpawn: () => { gitSpawns++; },
  });
  const elapsed = Date.now() - t0;

  assert.equal(prev.isGit, true);
  assert.equal(prev.canRevert, true);
  assert.equal(prev.files.length, 295);
  assert.equal(prev.conflicts.length, 5);
  assert.ok(gitSpawns <= 2 * N_TURNS + 10, `git 进程数 ${gitSpawns} 应 <= ${2 * N_TURNS + 10}`);
  perfLimit.below(elapsed, 3000, `预览耗时 ${elapsed}ms 应 < 3000ms`);
  t.diagnostic(`30 轮 × 300 文件真 git 预览：${elapsed}ms，git 进程数=${gitSpawns}`);
});

// ============================================================================
// 第三版复审后负责人修补（S1 必修）的回归测试
// ============================================================================

// 不落临时文件，直接把基线 f4e02af 的 code-view.js 按 remote/ 目录下的模块编译出来（相对依赖照常解析）
function loadBaseCodeView() {
  const repoTop = path.resolve(__dirname, '..', '..');
  let src;
  try {
    src = cp.execFileSync('git', ['show', 'f4e02af:remote/code-view.js'], { cwd: repoTop, windowsHide: true, maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'ignore'] }).toString('utf8');
  } catch {
    return null;
  }
  const Module = require('node:module');
  const filename = path.join(__dirname, '..', 'code-view.base-f4e02af.js');
  const m = new Module(filename, module);
  m.filename = filename;
  m.paths = Module._nodeModulePaths(path.dirname(filename));
  m._compile(src, filename);
  return m.exports;
}

// 本机会话控制面（带假 Claude 和可注入的会话存盘失败）
function makeLocalCs(t, bodyJs, files = { 'a.txt': 'a0\n', 'b.txt': 'b0\n' }) {
  const root = mkTemp(t, 'vpsc-fix-');
  const home = path.join(root, 'home');
  const conf = path.join(root, 'conf');
  const repo = path.join(home, 'repo');
  for (const d of [home, conf, repo]) fs.mkdirSync(d, { recursive: true });
  initRepo(repo, files);
  const fakeBin = makeFakeClaude(root, bodyJs);
  const ctl = { failSave: 0 };
  const opts = {
    HOME: home,
    CONF_DIR: conf,
    local: { env: {}, dirs: () => [repo] },
    bins: { claude: fakeBin },
    renameFile: async (src, dst) => {
      if (ctl.failSave > 0 && String(dst).endsWith('.json')) {
        ctl.failSave--;
        throw Object.assign(new Error('ENOSPC session save'), { code: 'ENOSPC' });
      }
      return fsp.rename(src, dst);
    },
  };
  const cs = createCodeSession(opts);
  t.after(() => cs.close());
  const get = (p, q = {}) => cs.handle(p, 'GET', new URLSearchParams(q), async () => ({}), 'console');
  const post = (p, b = {}, source = 'console') => cs.handle(p, 'POST', new URLSearchParams(), async () => b, source);
  const diskSession = (id) => JSON.parse(fs.readFileSync(path.join(conf, 'flow', 'code-sessions', id + '.json'), 'utf8'));
  return { root, home, conf, repo, cs, get, post, ctl, diskSession, opts };
}

test('修补 1：节点这一版不上报 codeSafeRewind2，只有 codeSnapshot 的节点撤回只退对话、绝不发文件写入', async (t) => {
  const agentSrc = fs.readFileSync(path.join(__dirname, '..', '..', 'local', 'node-agent.js'), 'utf8');
  assert.doesNotMatch(agentSrc, /codeSafeRewind2/, '节点能力上报里不能有 codeSafeRewind2（节点安全撤回这一版不开）');

  const h = makeControlPlane(t);
  initRepo(h.proj, { 'a.txt': 'a0\n' });
  // 和现在的节点一样：有 codeSnapshot，没有 codeSafeRewind2
  await h.registerNode('plain', { extra: { codeSnapshot: true, codeTerminal: true } });
  const [, s] = await h.post('/flow/code/session', { action: 'send', env: 'node:plain', project: 'demo', executor: 'claude', text: '改文件' });
  const p1 = await h.nodePost('plain', 'poll', { running: [] });
  await h.nodePost('plain', 'result', {
    kind: 'code', sessionId: s.id, turnN: 1, seq: p1.codeTurns[0].seq, status: 'completed', sid: 'sid-plain-1',
    snap: { isGit: true, base: 'a'.repeat(40), start: 'b'.repeat(40), end: 'c'.repeat(40) },
    changedFiles: [{ st: 'M', path: 'a.txt', add: 1, del: 1, bin: false }],
  });
  const [pc, pv] = await h.get('/flow/code/rewind-preview', { id: s.id, turn: '1' });
  assert.equal(pc, 200);
  assert.equal(pv.canRevert, false);
  const [rc, rr] = await h.post('/flow/code/revert', { action: 'rewind', id: s.id, turn: 1, revertFiles: true });
  assert.equal(rc, 501);
  assert.equal(rr.code, 'NODE_SAFE_REWIND_UNSUPPORTED');
  const [uc, ur] = await h.post('/flow/code/revert', { action: 'rewind-undo', id: s.id });
  assert.equal(uc, 501, ur.error);
  const poll = await h.nodePost('plain', 'poll', { running: [] });
  assert.equal(poll.codeReads, undefined, '没有新标记的节点绝不收到任何撤回 / 找回 / restore 请求');
  const pTrunc = h.post('/flow/code/revert', { action: 'rewind', id: s.id, turn: 1, revertFiles: false });
  const clean = await pollCodeRead(h, 'plain');
  assert.equal(clean.kind, 'refs-clean', '只退对话时最多清引用');
  await h.nodePost('plain', 'code-read', { id: clean.id, ok: true, data: { ok: true, removed: 1 } });
  const [tc, tr] = await pTrunc;
  assert.equal(tc, 200, tr.error);
  assert.equal(tr.session.turns.length, 0);
});

test('修补 2a：按轮 / 按文件撤销不再因终端占用（节点终端给了命令还没补回）被拒，和基线一致', async (t) => {
  const L = makeLocalCs(t, `
if (p.includes('第一轮')) {
  fs.writeFileSync(path.join(process.cwd(), 'a.txt'), 'a1\\n');
  fs.writeFileSync(path.join(process.cwd(), 'b.txt'), 'b1\\n');
}
`);
  const [, s1] = await L.post('/flow/code/session', { action: 'send', executor: 'claude', cwd: L.repo, text: '第一轮' });
  await waitIdle(L.get, s1.id, 1);
  await L.cs.close();
  const raw = L.diskSession(s1.id);
  raw.nodeTerm = { sid: 'sid-x', offset: 0, opened: false, cmd: 'claude --resume sid-x', at: Date.now() };
  fs.writeFileSync(path.join(L.conf, 'flow', 'code-sessions', s1.id + '.json'), JSON.stringify(raw));
  const cs2 = createCodeSession(L.opts);
  t.after(() => cs2.close());
  const get2 = (p, q = {}) => cs2.handle(p, 'GET', new URLSearchParams(q), async () => ({}), 'console');
  const post2 = (p, b = {}) => cs2.handle(p, 'POST', new URLSearchParams(), async () => b, 'console');
  const [, d] = await get2('/flow/code/session', { id: s1.id });
  assert.ok(d.nodeTerm, '会话上挂着没补回的终端');
  const [fc, fr] = await post2('/flow/code/revert', { action: 'revert-file', id: s1.id, path: 'b.txt', turn: 1, expectUpd: d.upd });
  assert.equal(fc, 200, fr.error);
  assert.equal(fs.readFileSync(path.join(L.repo, 'b.txt'), 'utf8'), 'b0\n');
  const [, d2] = await get2('/flow/code/session', { id: s1.id });
  const [tc, tr] = await post2('/flow/code/revert', { action: 'revert-turn', id: s1.id, turn: 1, expectUpd: d2.upd });
  assert.equal(tc, 200, tr.error);
  assert.equal(fs.readFileSync(path.join(L.repo, 'a.txt'), 'utf8'), 'a0\n');
});

test('修补 2b：节点出错回包的结构化字段和 500 只对撤回类请求生效，普通 files 等动作和基线一致', async (t) => {
  const h = makeControlPlane(t);
  await h.registerNode('worker', { extra: { codeSnapshot: true } });
  async function failWith(kind, reply) {
    const p = h.nodes.codeRead('worker', { kind, sessionId: 'cs12345678', project: 'demo', subdir: '' }, 5000).then(() => null, (e) => e);
    const rq = await pollCodeRead(h, 'worker');
    assert.equal(rq.kind, kind);
    await h.nodePost('worker', 'code-read', { id: rq.id, ok: false, ...reply });
    const err = await p;
    assert.ok(err, kind + ' 必须失败');
    return err;
  }
  const extra = { rollback: { ok: true, restored: [], skipped: [], failed: [] }, unrolledFiles: [], undoCommit: 'a'.repeat(40), tempTag: 'undo-tmp-x', realCwd: '/x', conflicts: ['a.txt'] };
  const eFiles = await failWith('files', { status: 500, error: '节点出错', data: extra });
  assert.equal(eFiles.status, 400, '普通动作 500 照基线转成 400');
  for (const k of ['fromNode', 'rollback', 'unrolledFiles', 'undoCommit', 'tempTag', 'realCwd', 'conflicts']) {
    assert.equal(eFiles[k], undefined, '普通动作不带 ' + k);
  }
  const eFiles409 = await failWith('files', { status: 409, error: '冲突', data: extra });
  assert.equal(eFiles409.status, 409);
  assert.equal(eFiles409.conflicts, undefined);

  const eTurn = await failWith('revert-turn', { status: 409, error: '冲突', data: { ...extra, conflicts: ['a.txt', 'b.txt'], conflictsTotal: 2 } });
  assert.equal(eTurn.status, 409);
  assert.deepEqual(eTurn.conflicts, ['a.txt', 'b.txt']);
  assert.equal(eTurn.conflictsTotal, 2);
  assert.equal(eTurn.fromNode, undefined);
  assert.equal(eTurn.rollback, undefined);
  const eTurn500 = await failWith('revert-turn', { status: 500, error: '节点出错' });
  assert.equal(eTurn500.status, 400, '按轮撤销的状态码和基线一致');

  const eApply = await failWith('rewind-apply', { status: 500, error: '写盘失败', data: extra });
  assert.equal(eApply.status, 500);
  assert.equal(eApply.fromNode, true);
  assert.deepEqual(eApply.rollback, extra.rollback);
  assert.equal(eApply.undoCommit, extra.undoCommit);
});

test('修补 2c：snapshotTree 除严格读盘外与基线同一棵树（目录类型转换、子模块、CRLF、软链接）', async (t) => {
  const base = loadBaseCodeView();
  if (!base) {
    t.diagnostic('仓库里没有基线提交 f4e02af（浅克隆等），这次不做对照');
    return;
  }
  const repo = mkTemp(t, 'vpsc-snapcmp-');
  initRepo(repo, { 'a.txt': 'a0\n', 'b.txt': 'b0\n', 'dir2file/x.txt': 'x0\n', 'conv.txt': 'c0\n', 'crlf.txt': 'l1\nl2\n' });
  // 子模块（gitlink 160000）：内层仓库新提交后，外层 ls-files --modified 会列出它
  const inner = path.join(repo, 'mod');
  fs.mkdirSync(inner);
  initRepo(inner, { 'm.txt': 'm0\n' });
  git(repo, 'add', 'mod');
  git(repo, 'commit', '-qm', 'add gitlink');
  fs.writeFileSync(path.join(inner, 'm.txt'), 'm1\n');
  git(inner, 'commit', '-qam', 'inner change');
  // 各种工作区改动
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a1\n');
  fs.unlinkSync(path.join(repo, 'b.txt'));
  fs.writeFileSync(path.join(repo, 'new.txt'), 'n1\n');
  fs.unlinkSync(path.join(repo, 'conv.txt'));
  fs.mkdirSync(path.join(repo, 'conv.txt'));
  fs.writeFileSync(path.join(repo, 'conv.txt', 'inside.txt'), 'i1\n'); // 受跟踪文件变成目录
  fs.writeFileSync(path.join(repo, 'crlf.txt'), 'l1\r\nl2\r\n');
  let links = true;
  try {
    fs.symlinkSync('a.txt', path.join(repo, 'link-in'));
  } catch (e) {
    if (e.code !== 'EPERM') throw e;
    links = false;
    t.diagnostic('没有建软链接的权限（EPERM），这次只对照普通文件、目录转换和子模块');
  }
  const cur = await codeView.snapshotTree(repo);
  const old = await base.snapshotTree(repo);
  assert.equal(cur.tree, old.tree, '和基线拍出同一棵树');
  const ls = git(repo, 'ls-tree', '-r', cur.tree);
  assert.match(ls, /^160000 commit [0-9a-f]+\tmod$/m, '子模块项保留');
  assert.match(ls, /\tconv\.txt\/inside\.txt$/m, '受跟踪文件变成目录后拍到目录里的新文件（和基线一致）');
  assert.doesNotMatch(ls, /\tconv\.txt$/m);
  assert.doesNotMatch(ls, /\tb\.txt$/m, '删掉的文件不在树里');
  if (links) {
    assert.match(ls, /^120000 blob [0-9a-f]+\tlink-in$/m, '项目内软链接照基线拍进去');
    // 悬空链接：基线在这里整次快照报「路径链接无效」（bug）；现在跳过这一项，其余照常拍
    fs.symlinkSync('missing-target', path.join(repo, 'link-dangling'));
    const withDangling = await codeView.snapshotTree(repo);
    assert.equal(withDangling.tree, cur.tree, '悬空链接跳过，树和没有它时一样');
  }
});

test('修补 3：快照时父目录真实路径取不到（EBUSY）→ 整次快照失败，不跳过文件', async (t) => {
  const repo = mkTemp(t, 'vpsc-prp-');
  initRepo(repo, { 'a.txt': 'a0\n' });
  fs.mkdirSync(path.join(repo, 'sub'));
  fs.writeFileSync(path.join(repo, 'sub', 'f.txt'), 'untracked-before-turn\n');
  const sid = 'csfix3fix3-0000-4000-8000-000000000003';
  const origRp = fs.realpathSync;
  const origNative = fs.realpathSync.native;
  const hit = (p) => String(p).includes(path.sep + 'sub');
  const busy = () => Object.assign(new Error('EBUSY: resource busy (realpath)'), { code: 'EBUSY' });
  const rp = function (p, ...args) {
    if (hit(p)) throw busy();
    return origRp.call(this, p, ...args);
  };
  rp.native = function (p, ...args) {
    if (hit(p)) throw busy();
    return origNative.call(this, p, ...args);
  };
  fs.realpathSync = rp;
  try {
    await assert.rejects(() => codeView.takeSnapshot(repo, sid, 't1-start'), /EBUSY/);
    await assert.rejects(() => codeView.snapshotTree(repo), /EBUSY/);
  } finally {
    fs.realpathSync = origRp;
  }
  assert.equal(fs.realpathSync.native, origNative);
  // 取得到之后正常拍到 sub/f.txt
  const ok = await codeView.snapshotTree(repo);
  assert.match(git(repo, 'ls-tree', '-r', ok.tree), /\tsub\/f\.txt$/m);
});

test('修补 4：改名同时改了内容、用户在旧名重建 → 两头都冲突；节点收得到 trackedRenames 数组', async (t) => {
  const sid = 'csfix4fix4-0000-4000-8000-000000000004';
  // 4a. 改名 + 改内容，用户在旧名重建：old 冲突，new 也不能删
  const repo = mkTemp(t, 'vpsc-renedit-');
  initRepo(repo, { 'old.txt': 'v0\n', 'keep.txt': 'k0\n' });
  const b = await codeView.takeSnapshot(repo, sid, 'base');
  const s1 = await codeView.takeSnapshot(repo, sid, 't1-start', { parentCommit: b.commit });
  fs.unlinkSync(path.join(repo, 'old.txt'));
  fs.writeFileSync(path.join(repo, 'new.txt'), 'v1\n');
  fs.writeFileSync(path.join(repo, 'keep.txt'), 'k1\n');
  const e1 = await codeView.takeSnapshot(repo, sid, 't1-end', { parentCommit: s1.commit });
  const sess = { id: sid, baseCommit: b.commit, turns: [{ n: 1, startCommit: s1.commit, endCommit: e1.commit, changedFiles: [{ path: 'new.txt', st: 'A' }, { path: 'old.txt', st: 'D' }] }] };
  fs.writeFileSync(path.join(repo, 'old.txt'), 'user-recreated\n');
  const prev = await codeView.previewRewind(repo, sess, 1);
  assert.deepEqual(prev.conflicts.map((c) => c.path).sort(), ['new.txt', 'old.txt']);
  assert.deepEqual(prev.files.map((f) => f.path), ['keep.txt']);
  assert.match(prev.conflicts.find((c) => c.path === 'new.txt').why, /同一轮里有删有加/);
  const ex = await codeView.executeRewind(repo, sess, 1, { sessionId: sid });
  assert.equal(fs.readFileSync(path.join(repo, 'new.txt'), 'utf8'), 'v1\n', '新名不许被删');
  assert.equal(fs.readFileSync(path.join(repo, 'old.txt'), 'utf8'), 'user-recreated\n');
  assert.equal(fs.readFileSync(path.join(repo, 'keep.txt'), 'utf8'), 'k0\n');
  assert.deepEqual(ex.files.map((f) => f.path), ['keep.txt']);

  // 4b. 同样的改名 + 改内容，没人动过：两头一起正常退回
  const repoOk = mkTemp(t, 'vpsc-renedit-ok-');
  initRepo(repoOk, { 'old.txt': 'v0\n' });
  const bo = await codeView.takeSnapshot(repoOk, sid, 'base');
  const so = await codeView.takeSnapshot(repoOk, sid, 't1-start', { parentCommit: bo.commit });
  fs.unlinkSync(path.join(repoOk, 'old.txt'));
  fs.writeFileSync(path.join(repoOk, 'new.txt'), 'v1\n');
  const eo = await codeView.takeSnapshot(repoOk, sid, 't1-end', { parentCommit: so.commit });
  const exOk = await codeView.executeRewind(repoOk, { id: sid, baseCommit: bo.commit, turns: [{ n: 1, startCommit: so.commit, endCommit: eo.commit }] }, 1, { sessionId: sid });
  assert.deepEqual(exOk.files.map((f) => f.path).sort(), ['new.txt', 'old.txt']);
  assert.equal(fs.readFileSync(path.join(repoOk, 'old.txt'), 'utf8'), 'v0\n');
  assert.equal(fs.existsSync(path.join(repoOk, 'new.txt')), false);

  // 4c. 节点收 trackedRenames 数组：第 1 轮只删 old、第 2 轮只加 new，靠 trackedRenames 连起来，new 被改 → old 也不动
  const nodeRoot = mkTemp(t, 'vpsc-nodeTR-');
  const proj = path.join(nodeRoot, 'proj');
  const nodeDir = path.join(nodeRoot, 'node-dir');
  fs.mkdirSync(proj);
  fs.mkdirSync(nodeDir);
  initRepo(proj, { 'old.txt': 'o0\n', 'z.txt': 'z0\n' });
  const nb = await codeView.takeSnapshot(proj, sid, 'base');
  const n1s = await codeView.takeSnapshot(proj, sid, 't1-start', { parentCommit: nb.commit });
  fs.unlinkSync(path.join(proj, 'old.txt'));
  const n1e = await codeView.takeSnapshot(proj, sid, 't1-end', { parentCommit: n1s.commit });
  const n2s = await codeView.takeSnapshot(proj, sid, 't2-start', { parentCommit: n1e.commit });
  fs.writeFileSync(path.join(proj, 'new.txt'), 'o0-edited\n');
  const n2e = await codeView.takeSnapshot(proj, sid, 't2-end', { parentCommit: n2s.commit });
  fs.writeFileSync(path.join(proj, 'new.txt'), 'user-touched\n');
  const cfg = { enabled: true, isolation: 'off', name: 'worker', concurrency: 1, executors: {}, projects: [{ id: 'demo', path: proj }] };
  const runner = createNodeCodeSessions({ dir: nodeDir, owner: nodeRoot, getConfig: () => cfg, post: async () => ({ ok: true }) });
  t.after(() => runner.stop());
  const nodeSession = {
    baseCommit: nb.commit,
    turns: [{ n: 1, startCommit: n1s.commit, endCommit: n1e.commit }, { n: 2, startCommit: n2s.commit, endCommit: n2e.commit }],
    trackedPaths: ['old.txt', 'new.txt'],
    trackedRenames: [{ from: 'old.txt', to: 'new.txt' }],
  };
  const res = await runner.handleRead({ id: 'r-tr', kind: 'rewind-preview', sessionId: sid, project: 'demo', subdir: '', session: nodeSession, turn: 1 }, cfg);
  assert.equal(res.ok, true, res.error);
  assert.deepEqual(res.data.conflicts.map((c) => c.path).sort(), ['new.txt', 'old.txt'], '节点按 trackedRenames 数组把两头连起来');
  const resNoTr = await runner.handleRead({ id: 'r-tr2', kind: 'rewind-preview', sessionId: sid, project: 'demo', subdir: '', session: { ...nodeSession, trackedRenames: [] }, turn: 1 }, cfg);
  assert.deepEqual(resNoTr.data.files.map((f) => f.path), ['old.txt'], '对照：没有改名记录时 old 会被单独退回');
});

test('修补 5：只出现在步骤记录里的路径不许强行退回；缺结束快照时没改过的文件不算改动（排除假 M）', async (t) => {
  const sid = 'csfix5fix5-0000-4000-8000-000000000005';
  // 5a. 第 2 轮缺结束快照，changedFiles 里写了 later.txt，但快照里从没有它；用户后来自己建了 later.txt
  const repo = mkTemp(t, 'vpsc-ow-');
  initRepo(repo, { 'main.txt': 'm0\n', 'safe.txt': 's0\n' });
  const base = await codeView.takeSnapshot(repo, sid, 'base');
  const t1s = await codeView.takeSnapshot(repo, sid, 't1-start', { parentCommit: base.commit });
  fs.writeFileSync(path.join(repo, 'safe.txt'), 's1\n');
  const t1e = await codeView.takeSnapshot(repo, sid, 't1-end', { parentCommit: t1s.commit });
  const t2s = await codeView.takeSnapshot(repo, sid, 't2-start', { parentCommit: t1e.commit });
  fs.writeFileSync(path.join(repo, 'main.txt'), 'm2\n');
  const t3s = await codeView.takeSnapshot(repo, sid, 't3-start', { parentCommit: t2s.commit });
  fs.writeFileSync(path.join(repo, 'main.txt'), 'm3\n');
  const t3e = await codeView.takeSnapshot(repo, sid, 't3-end', { parentCommit: t3s.commit });
  fs.writeFileSync(path.join(repo, 'later.txt'), 'user-created-later\n');
  const sess = {
    id: sid,
    baseCommit: base.commit,
    turns: [
      { n: 1, startCommit: t1s.commit, endCommit: t1e.commit },
      { n: 2, startCommit: t2s.commit, endCommit: '', changedFiles: [{ path: 'later.txt', st: 'A' }, { path: 'main.txt', st: 'M' }] },
      { n: 3, startCommit: t3s.commit, endCommit: t3e.commit },
    ],
  };
  const prev = await codeView.previewRewind(repo, sess, 1);
  const later = prev.conflicts.find((c) => c.path === 'later.txt');
  assert.ok(later, 'later.txt 判冲突');
  assert.equal(later.noOverwrite, true, '只来自步骤记录、没有快照依据的路径不许强行退回');
  const ex = await codeView.executeRewind(repo, sess, 1, { sessionId: sid, overwrite: ['later.txt'] });
  assert.equal(ex.files.some((f) => f.path === 'later.txt'), false);
  assert.equal(fs.readFileSync(path.join(repo, 'later.txt'), 'utf8'), 'user-created-later\n', '用户后来建的文件不能被删');

  // 5b. 最后一轮缺结束快照：只有真改过的文件算冲突，没改的文件不能因为临时索引没有时间缓存被报成改动
  const repo2 = mkTemp(t, 'vpsc-fakem-');
  const many = {};
  for (let i = 0; i < 12; i++) many[`same${i}.txt`] = `same-${i}\n`;
  initRepo(repo2, { ...many, 'x.txt': 'x0\n', 'run.sh': '#!/bin/sh\necho hi\n' });
  const b2 = await codeView.takeSnapshot(repo2, sid, 'base');
  const s2 = await codeView.takeSnapshot(repo2, sid, 't1-start', { parentCommit: b2.commit });
  fs.writeFileSync(path.join(repo2, 'x.txt'), 'x1\n');
  const prev2 = await codeView.previewRewind(repo2, { id: sid, baseCommit: b2.commit, turns: [{ n: 1, startCommit: s2.commit, endCommit: '' }] }, 1);
  assert.deepEqual(prev2.conflicts.map((c) => c.path), ['x.txt'], '没改过的文件不进冲突清单');
  assert.equal(prev2.files.length, 0);
});

test('修补 6：替换文件不放宽原有权限，临时文件先以 0600 创建', async (t) => {
  const sid = 'csfix6fix6-0000-4000-8000-000000000006';
  const repo = mkTemp(t, 'vpsc-perm-');
  initRepo(repo, { 'a.txt': 'a0\n', 'c.txt': 'c0\n' });
  if (process.platform !== 'win32') fs.chmodSync(path.join(repo, 'a.txt'), 0o600);
  const b = await codeView.takeSnapshot(repo, sid, 'base');
  const s1 = await codeView.takeSnapshot(repo, sid, 't1-start', { parentCommit: b.commit });
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a1\n');
  fs.unlinkSync(path.join(repo, 'c.txt'));
  const e1 = await codeView.takeSnapshot(repo, sid, 't1-end', { parentCommit: s1.commit });
  const origOpen = fsp.open;
  const tmpModes = [];
  fsp.open = async function (p, flags, mode, ...rest) {
    if (String(p).includes('.vpsc-rw-')) tmpModes.push(mode);
    return origOpen.call(this, p, flags, mode, ...rest);
  };
  let ex;
  try {
    ex = await codeView.executeRewind(repo, { id: sid, baseCommit: b.commit, turns: [{ n: 1, startCommit: s1.commit, endCommit: e1.commit }] }, 1, { sessionId: sid });
  } finally {
    fsp.open = origOpen;
  }
  assert.deepEqual(ex.files.map((f) => f.path).sort(), ['a.txt', 'c.txt']);
  assert.ok(tmpModes.length >= 2);
  assert.ok(tmpModes.every((m) => m === 0o600), '临时文件一律先以 0600 创建');
  assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'a0\n');
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(path.join(repo, 'a.txt')).mode & 0o777, 0o600, '原文件 0600 撤回后还是 0600');
    assert.equal(fs.statSync(path.join(repo, 'c.txt')).mode & 0o777, 0o666 & ~process.umask(), '重建的文件按默认权限');
    // 只改可执行位：0600 的普通文件变成可执行 → 0700，不会多出组和其他人的权限
    const repoX = mkTemp(t, 'vpsc-permx-');
    initRepo(repoX, { 'tool.sh': 'echo 0\n' });
    fs.chmodSync(path.join(repoX, 'tool.sh'), 0o755);
    git(repoX, 'add', 'tool.sh');
    git(repoX, 'commit', '-qm', 'exec');
    const xb = await codeView.takeSnapshot(repoX, sid, 'base');
    const xs = await codeView.takeSnapshot(repoX, sid, 't1-start', { parentCommit: xb.commit });
    fs.chmodSync(path.join(repoX, 'tool.sh'), 0o600);
    fs.writeFileSync(path.join(repoX, 'tool.sh'), 'echo 1\n');
    const xe = await codeView.takeSnapshot(repoX, sid, 't1-end', { parentCommit: xs.commit });
    await codeView.executeRewind(repoX, { id: sid, baseCommit: xb.commit, turns: [{ n: 1, startCommit: xs.commit, endCommit: xe.commit }] }, 1, { sessionId: sid });
    assert.equal(fs.statSync(path.join(repoX, 'tool.sh')).mode & 0o777, 0o700);
  }
});

test('修补 7：几百个长路径一起找回时 git 命令行按长度分批（Windows 上限按 30000 字符算）', async (t) => {
  const sid = 'csfix7fix7-0000-4000-8000-000000000007';
  const repo = mkTemp(t, 'vpsc-long-');
  const names = [];
  const files = {};
  for (let i = 0; i < 300; i++) {
    const rel = `d/${'n'.repeat(100)}-${String(i).padStart(3, '0')}.txt`;
    names.push(rel);
    files[rel] = `v0-${i}\n`;
  }
  initRepo(repo, files);
  const b = await codeView.takeSnapshot(repo, sid, 'base');
  const s1 = await codeView.takeSnapshot(repo, sid, 't1-start', { parentCommit: b.commit });
  for (let i = 0; i < names.length; i++) fs.writeFileSync(path.join(repo, names[i]), `v1-${i}\n`);
  const e1 = await codeView.takeSnapshot(repo, sid, 't1-end', { parentCommit: s1.commit });
  const ex = await codeView.executeRewind(repo, { id: sid, baseCommit: b.commit, turns: [{ n: 1, startCommit: s1.commit, endCommit: e1.commit }] }, 1, { sessionId: sid });
  assert.equal(ex.files.length, 300);
  const undoRec = { at: Date.now(), commit: ex.undoCommit, files: ex.files.map((f) => f.path), after: ex.after, before: ex.before, sessionId: sid, realCwd: ex.realCwd };
  let maxChars = 0;
  let lsTreeCalls = 0;
  const u = await codeView.undoRewind(repo, undoRec, {
    sessionId: sid,
    onGitSpawn: (args) => {
      const n = args.reduce((sum, a) => sum + String(a).length + 3, 0);
      if (n > maxChars) maxChars = n;
      if (args.includes('ls-tree')) lsTreeCalls++;
    },
  });
  assert.equal(u.files.length, 300);
  assert.ok(maxChars < 30000, `单条 git 命令参数 ${maxChars} 字符，应在 30000 以内`);
  assert.ok(lsTreeCalls >= 2, '300 个约 110 字符的路径要分成至少两批');
  assert.equal(fs.readFileSync(path.join(repo, names[299]), 'utf8'), 'v1-299\n');
});

test('修补 9：本机撤回 / 找回过程中会话存盘失败，内存退回存盘前，和磁盘一致', async (t) => {
  const L = makeLocalCs(t, `
if (p.includes('第一轮')) {
  fs.writeFileSync(path.join(process.cwd(), 'a.txt'), 'a1\\n');
  fs.writeFileSync(path.join(process.cwd(), 'b.txt'), 'b1\\n');
}
`);
  const [, s1] = await L.post('/flow/code/session', { action: 'send', executor: 'claude', cwd: L.repo, text: '第一轮' });
  const d1 = await waitIdle(L.get, s1.id, 1);

  // 9a. 只退对话（revertFiles:false）存盘失败 → 内存不截
  L.ctl.failSave = 1;
  const [c1, r1] = await L.post('/flow/code/revert', { action: 'rewind', id: s1.id, turn: 1, revertFiles: false, expectUpd: d1.upd });
  assert.equal(c1, 500, r1.error);
  const [, m1] = await L.get('/flow/code/session', { id: s1.id });
  assert.equal(m1.turns.length, 1, '内存没截');
  assert.equal(L.diskSession(s1.id).turns.length, 1, '磁盘也没截');
  assert.equal(m1.upd, d1.upd);

  // 9b. 写到一半失败 + 回滚也失败 + 存找回记录又失败 → 内存不留 undo、对话不截，回包给出临时引用
  const origRename = fsp.rename;
  let aCount = 0;
  fsp.rename = async function (src, dst) {
    if (String(dst).endsWith(path.sep + 'b.txt')) throw Object.assign(new Error('EPERM on b'), { code: 'EPERM' });
    if (String(dst).endsWith(path.sep + 'a.txt')) {
      aCount++;
      if (aCount >= 2) throw Object.assign(new Error('EPERM rollback on a'), { code: 'EPERM' });
    }
    return origRename.call(this, src, dst);
  };
  let r2;
  try {
    L.ctl.failSave = 1;
    r2 = await L.post('/flow/code/revert', { action: 'rewind', id: s1.id, turn: 1, expectUpd: m1.upd });
  } finally {
    fsp.rename = origRename;
    L.ctl.failSave = 0;
  }
  assert.equal(r2[0], 500);
  assert.equal(r2[1].undoSaveFailed, true);
  assert.ok(r2[1].refRetry?.tempTag);
  assert.equal(r2[1].rollback?.ok, false);
  const [, m2] = await L.get('/flow/code/session', { id: s1.id });
  assert.equal(m2.undo, undefined, '找回记录没存上，内存也不留');
  assert.equal(L.diskSession(s1.id).undo, undefined);
  assert.equal(m2.turns.length, 1);
  assert.equal(git(L.repo, 'cat-file', '-t', r2[1].refRetry.tempTag ? git(L.repo, 'rev-parse', 'refs/vpsc/code/' + s1.id + '/' + r2[1].refRetry.tempTag) : ''), 'commit', '临时引用还在');
  fs.writeFileSync(path.join(L.repo, 'a.txt'), 'a1\n'); // 手工把残留的 a.txt 改回第 1 轮结束的样子

  // 9c. 正常撤回后找回，找回时存盘失败 → 文件已找回，内存 undo 还在（和磁盘一致）
  const [, m3] = await L.get('/flow/code/session', { id: s1.id });
  const [c3, r3] = await L.post('/flow/code/revert', { action: 'rewind', id: s1.id, turn: 1, expectUpd: m3.upd });
  assert.equal(c3, 200, r3.error);
  assert.equal(fs.readFileSync(path.join(L.repo, 'a.txt'), 'utf8'), 'a0\n');
  L.ctl.failSave = 1;
  const [c4, r4] = await L.post('/flow/code/revert', { action: 'rewind-undo', id: s1.id, expectUpd: r3.session.upd });
  L.ctl.failSave = 0;
  assert.equal(c4, 500);
  assert.match(r4.error, /文件已经找回，但会话保存失败/);
  assert.deepEqual(r4.restoredFiles.map((f) => f.path).sort(), ['a.txt', 'b.txt']);
  const [, m4] = await L.get('/flow/code/session', { id: s1.id });
  assert.ok(m4.undo, '内存里的找回记录退回存盘前（还在）');
  assert.ok(L.diskSession(s1.id).undo, '磁盘上也还在');
  assert.equal(m4.upd, r3.session.upd);
  assert.equal(fs.readFileSync(path.join(L.repo, 'a.txt'), 'utf8'), 'a1\n');
});

test('修补 11：revertTurn 与基线逐字段真对照（同一批真实 git 场景）', async (t) => {
  const base = loadBaseCodeView();
  if (!base) {
    t.diagnostic('仓库里没有基线提交 f4e02af（浅克隆等），这次不做对照');
    return;
  }
  const sid = 'csfix11fix-0000-4000-8000-000000000011';
  const readAll = (dir) => {
    const out = {};
    const walk = (rel) => {
      for (const ent of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
        if (ent.name === '.git') continue;
        const r = rel ? rel + '/' + ent.name : ent.name;
        if (ent.isDirectory()) walk(r);
        else out[r] = fs.readFileSync(path.join(dir, r), 'utf8');
      }
    };
    walk('');
    return out;
  };
  // 每个场景：建仓库 → 拍快照 → 本轮改动 → 轮后外部改动；返回会话和要撤的轮
  const scenarios = {
    '恢复 / 删除 / 未变 / 反向补丁': async (repo) => {
      initRepo(repo, { 'a.txt': 'line1\nline2\nline3\nline4\nline5\nline6\n', 'b.txt': 'b0\n', 'u.txt': 'u0\n', 'gone.txt': 'g0\n' });
      const b = await codeView.takeSnapshot(repo, sid, 'base');
      const s1 = await codeView.takeSnapshot(repo, sid, 't1-start', { parentCommit: b.commit });
      fs.writeFileSync(path.join(repo, 'a.txt'), 'line1-t1\nline2\nline3\nline4\nline5\nline6\n');
      fs.writeFileSync(path.join(repo, 'b.txt'), 'b1\n');
      fs.writeFileSync(path.join(repo, 'u.txt'), 'u1\n');
      fs.writeFileSync(path.join(repo, 'new.txt'), 'n1\n');
      fs.unlinkSync(path.join(repo, 'gone.txt'));
      const e1 = await codeView.takeSnapshot(repo, sid, 't1-end', { parentCommit: s1.commit });
      fs.writeFileSync(path.join(repo, 'a.txt'), 'line1-t1\nline2\nline3\nline4\nline5\nline6-ext\n');
      fs.writeFileSync(path.join(repo, 'u.txt'), 'u0\n');
      return { session: { id: sid, baseCommit: b.commit, turns: [{ n: 1, startCommit: s1.commit, endCommit: e1.commit }] }, turn: 1 };
    },
    '两轮里撤第 1 轮（第 2 轮改了别的文件）': async (repo) => {
      initRepo(repo, { 'a.txt': 'a0\n', 'b.txt': 'b0\n' });
      const b = await codeView.takeSnapshot(repo, sid, 'base');
      const s1 = await codeView.takeSnapshot(repo, sid, 't1-start', { parentCommit: b.commit });
      fs.writeFileSync(path.join(repo, 'a.txt'), 'a1\n');
      const e1 = await codeView.takeSnapshot(repo, sid, 't1-end', { parentCommit: s1.commit });
      const s2 = await codeView.takeSnapshot(repo, sid, 't2-start', { parentCommit: e1.commit });
      fs.writeFileSync(path.join(repo, 'b.txt'), 'b2\n');
      const e2 = await codeView.takeSnapshot(repo, sid, 't2-end', { parentCommit: s2.commit });
      return { session: { id: sid, baseCommit: b.commit, turns: [{ n: 1, startCommit: s1.commit, endCommit: e1.commit }, { n: 2, startCommit: s2.commit, endCommit: e2.commit }] }, turn: 1 };
    },
    '改名': async (repo) => {
      initRepo(repo, { 'old.txt': 'same body\n', 'c.txt': 'c0\n' });
      const b = await codeView.takeSnapshot(repo, sid, 'base');
      const s1 = await codeView.takeSnapshot(repo, sid, 't1-start', { parentCommit: b.commit });
      fs.renameSync(path.join(repo, 'old.txt'), path.join(repo, 'new.txt'));
      fs.writeFileSync(path.join(repo, 'c.txt'), 'c1\n');
      const e1 = await codeView.takeSnapshot(repo, sid, 't1-end', { parentCommit: s1.commit });
      return { session: { id: sid, baseCommit: b.commit, turns: [{ n: 1, startCommit: s1.commit, endCommit: e1.commit, changedFiles: [{ st: 'R', path: 'new.txt', from: 'old.txt' }, { st: 'M', path: 'c.txt' }] }] }, turn: 1 };
    },
    '单个冲突（409）': async (repo) => {
      initRepo(repo, { 'a.txt': 'a0\n', 'b.txt': 'b0\n' });
      const b = await codeView.takeSnapshot(repo, sid, 'base');
      const s1 = await codeView.takeSnapshot(repo, sid, 't1-start', { parentCommit: b.commit });
      fs.writeFileSync(path.join(repo, 'a.txt'), 'a1\n');
      fs.writeFileSync(path.join(repo, 'b.txt'), 'b1\n');
      const e1 = await codeView.takeSnapshot(repo, sid, 't1-end', { parentCommit: s1.commit });
      fs.writeFileSync(path.join(repo, 'a.txt'), 'a-external\n');
      return { session: { id: sid, baseCommit: b.commit, turns: [{ n: 1, startCommit: s1.commit, endCommit: e1.commit }] }, turn: 1 };
    },
    '轮里没改文件': async (repo) => {
      initRepo(repo, { 'a.txt': 'a0\n' });
      const b = await codeView.takeSnapshot(repo, sid, 'base');
      const s1 = await codeView.takeSnapshot(repo, sid, 't1-start', { parentCommit: b.commit });
      const e1 = await codeView.takeSnapshot(repo, sid, 't1-end', { parentCommit: s1.commit });
      return { session: { id: sid, baseCommit: b.commit, turns: [{ n: 1, startCommit: s1.commit, endCommit: e1.commit }] }, turn: 1 };
    },
  };
  const outcome = async (fn) => {
    try {
      return { ok: await fn() };
    } catch (e) {
      return { err: { status: e.status, message: e.message, extra: Object.keys(e).filter((k) => k !== 'status').sort() } };
    }
  };
  for (const [name, build] of Object.entries(scenarios)) {
    const repoBase = mkTemp(t, 'vpsc-rtb-');
    const repoCur = mkTemp(t, 'vpsc-rtc-');
    const sb = await build(repoBase);
    const sc = await build(repoCur);
    const rb = await outcome(() => base.revertTurn(repoBase, sb.session, sb.turn));
    const rc = await outcome(() => codeView.revertTurn(repoCur, sc.session, sc.turn));
    if (rb.err) {
      assert.ok(rc.err, name + '：基线报错，现在也要报错');
      assert.equal(rc.err.status, rb.err.status, name);
      assert.equal(rc.err.message, rb.err.message, name);
      // 唯一允许的差别：409 里多了完整冲突清单
      assert.deepEqual(rc.err.extra.filter((k) => k !== 'conflicts' && k !== 'conflictsTotal'), rb.err.extra, name);
    } else {
      assert.deepStrictEqual(rc.ok, rb.ok, name + '：返回逐字段一致（含 files 顺序）');
    }
    assert.deepStrictEqual(readAll(repoCur), readAll(repoBase), name + '：撤销后磁盘内容一致');
    assert.deepStrictEqual(sc.session.turns.map((x) => x.revertedFiles), sb.session.turns.map((x) => x.revertedFiles), name + '：会话上记的已撤销文件一致');
  }
});
