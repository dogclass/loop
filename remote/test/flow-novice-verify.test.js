'use strict';
// N1 ④ 新手卡点：验收命令自动找（只认常见测试入口）、找不到做基础检查标「未自动检查」、手机照样能批普通单
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const flow = require('../flow.js');
const verifyMod = require('../flow-verify.js');

async function fixture(t, edition = 'personal') {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'novice-verify-')), conf = path.join(home, 'conf');
  fs.mkdirSync(path.join(conf, 'flow'), { recursive: true });
  const f = flow({ HOME: home, CONF_DIR: conf, edition }, { noTimers: true, offlineExecutors: true });
  t.after(async () => { f._t.saveNow(); await fs.promises.rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });
  await f.nodes.register({ action: 'add', name: 'worker' });
  await f.nodes.handle('worker', '/node/hello', { node: 'worker', v: 1, version: 'test', requiresApproval: false, platform: 'linux', sandboxed: 'bwrap',
    concurrency: 1, executors: [{ id: 'opencode' }], projects: [
      { id: 'web', label: 'web', path: '/web', verifySuggest: [{ cmd: 'CLAUDE.md 里的 ./deploy.sh check', why: '文档' }, { cmd: 'npm test', why: 'package.json 的 test：node --test' }] },
      { id: 'notes', label: 'notes', path: '/notes', verifySuggest: [{ cmd: './run-everything.sh check', why: 'CLAUDE.md 里写着' }] },
      { id: 'plain', label: 'plain', path: '/plain' }] });
  const poll = () => f.nodes.handle('worker', '/node/poll', { v: 1, running: [] });
  const find = id => f._t.jobs().find(x => x.id === id);
  async function finish(j, added) {
    const [spec] = (await poll()).jobs.filter(s => s.id === j.id);
    const bytes = Buffer.from(`diff --git a/a.txt b/a.txt\nnew file mode 100644\n--- /dev/null\n+++ b/a.txt\n@@ -0,0 +1,${added.length} @@\n${added.map(l => '+' + l).join('\n')}\n`);
    await f.nodes.handle('worker', '/node/result', { v: 1, id: j.id, attempt: spec.attempt, status: 'ok', answer: '改好了', rounds: 1, verifies: [],
      files: [{ st: 'A', path: 'a.txt', add: added.length, del: 0, bin: false }], patch: bytes.toString('base64'),
      sha256: crypto.createHash('sha256').update(bytes).digest('hex'), patchSize: bytes.length });
    return find(j.id);
  }
  const phone = async id => (await f.handle('/flow/job', 'GET', new URLSearchParams({ id }), () => ({}), 'feishu'))[1].phoneBlock;
  return { f, poll, find, finish, phone };
}

test('常见测试入口才自动拿来用：npm / pnpm / yarn test、pytest、cargo test、go test、make test、node --test', () => {
  for (const ok of ['npm test', 'pnpm run lint', 'yarn run typecheck', 'pytest -q', 'cargo test', 'go test ./...', 'make check', 'node --test test/*.test.js', 'cd web && npm test'])
    assert.ok(verifyMod.commonEntry(ok), ok);
  for (const bad of ['./deploy.sh check', 'npm run build', 'npm test && rm -rf /', 'cd .. ; npm test', 'make deploy', 'python -c "x"', '', null])
    assert.ok(!verifyMod.commonEntry(bad), String(bad));
});

test('项目里有常见测试：写单自动用它，单上写明跑了什么；不当「临时命令」，不挡手机', async t => {
  const { f, find } = await fixture(t);
  const j = find((await f._t.create({ node: 'worker', project: 'web', executor: 'opencode', mode: 'write', prompt: '修登录页的错别字' })).id);
  assert.equal(j.verify, 'npm test');
  assert.equal(j.verifySource, 'auto');
  assert.match(j.log, /自动检查：改完跑 npm test（package.json 的 test/);
  assert.equal(j.noVerify, undefined);
  // 文档里写的任意脚本不自动跑
  const k = find((await f._t.create({ node: 'worker', project: 'notes', executor: 'opencode', mode: 'write', prompt: '整理笔记' })).id);
  assert.equal(k.verify, '');
  assert.match(k.log, /没设验收命令/);
});

test('找不到测试：只做基础检查、标「未自动检查」，电脑上列出、手机照样能批；留着冲突标记就回电脑', async t => {
  const { f, finish, phone } = await fixture(t);
  const a = await f._t.create({ node: 'worker', project: 'plain', executor: 'opencode', mode: 'write', prompt: '把说明改通顺' });
  const ja = await finish(a, ['你好']);
  assert.equal(ja.status, 'awaiting', ja.log);
  assert.deepEqual(ja.basicCheck, { ok: true });
  assert.match(ja.log, /基础检查：改动里没有留下冲突标记/);
  assert.ok(ja.risk.some(r => /^未自动检查/.test(r)), ja.risk.join('；'));
  assert.deepEqual(await phone(a.id), []);

  const b = await f._t.create({ node: 'worker', project: 'plain', executor: 'opencode', mode: 'write', prompt: '合一下两段说明' });
  const jb = await finish(b, ['<<<<<<< HEAD', '甲', '=======', '乙', '>>>>>>> other']);
  assert.deepEqual(jb.basicCheck, { ok: false });
  assert.ok((await phone(b.id)).some(r => /冲突标记/.test(r)));
  // 真去批（U8）：显示能批，提交也不能被 403 挡回电脑
  const approve = async (j) => (await f.handle('/flow/action', 'POST', new URLSearchParams(), () => ({ id: j.id, action: 'approve', sha256: j.sha256 }), 'feishu'));
  assert.equal((await approve(jb))[0], 403, '留着冲突标记：手机批不了');
  const [code, body] = await approve(ja);
  assert.notEqual(code, 403, JSON.stringify(body));
});

test('回环版：主控派的写单找不到测试也不拦（个人版照旧要先有验收）', async t => {
  const personal = await fixture(t);
  await assert.rejects(personal.f._t.create({ node: 'worker', project: 'plain', executor: 'opencode', mode: 'write', prompt: '改说明' }, { trustedFrom: 'claude' }), /写单要先有验收/);
  const loop = await fixture(t, 'loop');
  const j = loop.find((await loop.f._t.create({ node: 'worker', project: 'plain', executor: 'opencode', mode: 'write', prompt: '改说明' }, { trustedFrom: 'claude' })).id);
  assert.equal(j.noVerify, true);
});

test('内置改名检查（模板「批量改名」）：算自动检查，不当「临时命令」，不挡手机', async t => {
  const { f, find, poll, phone } = await fixture(t);
  const a = await f._t.create({ node: 'worker', project: 'plain', executor: 'opencode', mode: 'write', prompt: '整理文件名', verify: verifyMod.RENAME_CHECK, needs_approval: true }); // 模板默认「改动先给我看」
  const j = find(a.id);
  assert.equal(j.verify, verifyMod.RENAME_CHECK);
  assert.equal(j.verifySource, 'builtin');
  assert.equal(j.noVerify, undefined);
  const [spec] = (await poll()).jobs.filter(s => s.id === a.id);
  assert.equal(spec.verify, verifyMod.RENAME_CHECK, '原样交给节点，节点认出来在本机核对');
  const bytes = Buffer.from('diff --git a/a.txt b/2026-a.txt\nsimilarity index 100%\nrename from a.txt\nrename to 2026-a.txt\n');
  await f.nodes.handle('worker', '/node/result', { v: 1, id: a.id, attempt: spec.attempt, status: 'ok', answer: '改好了', rounds: 1,
    verifies: [{ code: 0, out: '改名检查通过：改了 1 个文件的名字或位置，文件总数没变，内容一字没改', at: Date.now() }],
    files: [{ st: 'R', from: 'a.txt', path: '2026-a.txt', add: 0, del: 0, bin: false }], patch: bytes.toString('base64'),
    sha256: crypto.createHash('sha256').update(bytes).digest('hex'), patchSize: bytes.length });
  const done = find(a.id);
  assert.equal(done.status, 'awaiting', done.log);
  assert.ok(!done.risk.some(r => /临时给的|未自动检查/.test(r)), done.risk.join('；'));
  assert.deepEqual(await phone(a.id), []);
});
