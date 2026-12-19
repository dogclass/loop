'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const memory = require('../flow-memory.js');
const { repoKey, normRepo } = require('../flow-repo.js');
const { testWindow } = require('./fixtures/window.js');
const { fixtureResult } = require('./helpers/fake-node.js');
const { checkKeyWrite, actionPath } = require('../window-proof.js');
const { ymd } = require('../time.js');
const tiers = require('../phone-tiers.js');

test.beforeEach(t => require('./fixtures/loop-io.js')(require('../platform/index.js'), (obj, key, fn) => t.mock.method(obj, key, fn)));
const rule = (title = '防空值', text = '先检查空值，再处理输入', form = 'lesson') =>
  ({ title, text, form, keywords: ['空值'] });
const lesson = (title = '跨月', text = '跨月时按本地日期取整') => ({ title, text, kind: 'review' });
const cause = (t, symptom = '跨月统计失败') => ({ t, source: 'verify', symptom, category: 'logic',
  fix: '根因是月份偏移，以后先取整', files: ['lib/day.js'], commit: 'a'.repeat(40) });
const pack = fields => ({ v: 1, kind: 'loop.memory', repo: 'source', exportedAt: Date.now(),
  rules: [], lessons: [], verify: [], locks: [], rootcause: [], ...fields });
const redlines = { version: 1, remind: ['保持兼容'], rules: [{ id: 'check', title: '检查权限', paths: ['src/**'], verify: ['npm test'] }] };
const target = (node, project = 'demo') => repoKey({ node, project });
function fixture(t, loop = false) {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-memory-')));
  const conf = path.join(home, '.config', 'vpsc'), dir = path.join(conf, 'flow');
  const node = loop ? 'local-pc' : 'worker', repo = target(node), sign = testWindow(conf);
  const cwd = path.join(home, 'project'), local = repoKey({ cwd });
  fs.mkdirSync(dir, { recursive: true }); fs.mkdirSync(cwd);
  const file = name => path.join(dir, name);
  const put = (name, value) => fs.writeFileSync(file(name), JSON.stringify(value));
  const read = name => fs.existsSync(file(name)) ? JSON.parse(fs.readFileSync(file(name), 'utf8')) : null;
  const state = { at: Date.now() };
  function causeRows(rows) {
    fs.mkdirSync(file('rootcause'), { recursive: true });
    for (const r of rows) fs.appendFileSync(file('rootcause/' + ymd(r.t).slice(0, 7) + '.jsonl'), JSON.stringify(r) + '\n');
  }
  let api;
  function boot(extra) {
    api?._t.saveNow();
    api = require('../flow.js')({ HOME: home, CONF_DIR: conf, edition: loop ? 'loop' : 'personal', localControl: loop, ...extra },
      { noTimers: true, offlineExecutors: true, now: () => state.at });
    api.cfg().textModel = 'off';
    return api;
  }
  const call = (route, b, source = 'console', query = {}) => api.handle('/flow/' + route, b ? 'POST' : 'GET',
    new URLSearchParams(query), () => b, source);
  const ok = async (...args) => {
    const [status, data] = await call(...args);
    assert.equal(status, 200, data.error);
    return data;
  };
  const post = (route, fields) => api.nodes.handle(node, '/node/' + route, { v: 1, ...fields });
  async function hello(root = cwd) {
    if (!api.nodes.isRegistered(node)) await api.nodes.register(sign({ action: 'add', name: node, id: node }));
    const text = JSON.stringify(redlines);
    await post('hello', { node, platform: loop ? process.platform : 'linux', version: 'test', concurrency: 1, lockCheck: true,
      requiresApproval: loop, ...(!loop && { sandboxed: 'bwrap' }), executors: [{ id: 'codex' }],
      projects: [{ id: 'demo', label: '示范项目', path: root, redlines: { text, sha256: crypto.createHash('sha256').update(text).digest('hex') } },
        { id: 'other', label: '另一项目', path: home }, { id: 'broken', label: '红线有错', path: dir, redlinesError: '文件不完整' }] });
  }
  const action = body => ok('window-action', sign(body), 'client');
  const page = id => ok('memory', null, 'console', id ? { repo: id } : {});
  const download = id => action({ action: 'memory-export', id });
  const preview = (id, file) => action({ action: 'memory-preview', id, values: { file } });
  const confirm = (p, selected = p.rows.filter(r => r.state === 'new').map(r => r.index)) =>
    action({ action: 'memory-import', id: p.repo, values: { token: p.token, selected } });
  t.after(async () => {
    api?._t.saveNow();
    await fs.promises.rm(home, { recursive: true, force: true, maxRetries: 5 });
  });
  return { home, conf, dir, file, put, read, cwd, local, node, repo, state, causeRows, sign, boot, call, ok, post, hello, action,
    page, download, preview, confirm, get api() { return api; } };
}

test('按 A 的产品列仓库，五块都认旧键，根因搜索先限定仓库，节点红线只认节点快照', async t => {
  const f = fixture(t), { at } = f.state;
  const alias = 'worker:demo', dir = f.cwd + path.sep;
  f.put('products.json', { [f.repo]: { firstJobAt: at, activeDays: [ymd(at)], userMs: 0 }, [f.local]: { firstJobAt: at, activeDays: [ymd(at)], userMs: 0 } });
  f.put('config.json', { products: { 网站: [f.repo, f.local] }, verify: { [alias]: 'npm run test', [dir]: 'node --test' } });
  f.put('rules.json', { events: [], drafts: [{ ...rule(), id: 'a', t: at, status: 'pending', repo: alias }],
    rules: [{ ...rule(), id: 'b', status: 'retired', repo: dir }, { ...rule(), id: 'c', status: 'active', repo: alias, lessonRepo: f.repo, effectiveAt: at }] });
  f.put('lessons.json', { [alias]: [{ ...lesson(), t: at, id: 'old' }], [f.repo]: [{ ...lesson(), t: at, id: 'c', pinned: true }],
    [dir]: [{ ...lesson(), t: at, id: 'local' }] });
  f.put('locks.json', { [f.repo]: ['tests/index.test.js'] });
  f.causeRows([{ ...cause(at), repo: f.repo, id: 'one' }, { ...cause(at), repo: alias, id: 'two' }, { ...cause(at), repo: f.local, id: 'three' }]);
  fs.mkdirSync(path.join(f.cwd, '.vpsc'));
  fs.writeFileSync(path.join(f.cwd, '.vpsc/redlines.json'), JSON.stringify({ version: 1, remind: ['派单机专用'] }));
  f.boot(); await f.hello();
  const d = await f.page();
  assert.equal(d.repo, f.repo);
  assert.deepEqual(d.repos.filter(x => x.product === '网站').map(x => x.repo).sort(), [f.local, f.repo].sort());
  assert.equal(d.repos.find(r => r.repo === f.repo).pending, 1);
  assert.equal(d.rules[0].status, 'active'); assert.equal(d.drafts[0].status, 'pending');
  assert.deepEqual(d.lessons.map(x => x.id).sort(), ['c', 'old']);
  assert.deepEqual(d.verify, ['npm run test']); assert.deepEqual(d.locks, ['tests/index.test.js']);
  assert.deepEqual(d.redlines.rules, redlines.rules);
  assert.equal((await f.ok('memory', null, 'console', { node: f.node, project: 'demo', locks: 1 })).verify, d.verify[0]);
  assert.equal((await f.ok('memory', null, 'console', { cwd: f.cwd, locks: 1 })).verify, 'node --test');
  assert.equal((await f.page(target(f.node, 'broken'))).redlinesError, '文件不完整');
  const local = await f.page(dir);
  assert.deepEqual(local.rules.map(x => x.id), ['b']); assert.equal(local.lessons.length, 1);
  assert.deepEqual(local.redlines.remind, ['派单机专用']); assert.deepEqual(local.verify, ['node --test']);
  const search = only => f.ok('rootcause', null, 'console', { repo: alias, q: '跨月', category: 'logic', only });
  assert.deepEqual((await search(1)).list.map(x => x.id).sort(), ['one', 'two']);
  assert.equal((await search(0)).list.length, 3);
  assert.deepEqual((await f.page(alias)).repos, d.repos);
});

test('导出只取白名单，原文摘要和相对路径可读，账号、密钥、路径、补丁和原始日志不落出', async t => {
  const f = fixture(t), { at } = f.state, repo = f.repo, root = 'C:\\Users\\Alice\\My App';
  const secret = 'sk-' + 'X'.repeat(18), token = 'lc1_' + 't'.repeat(36);
  const extra = { account: 'personal-login', credentials: { token }, loopdata: 'private-measure',
    patch: 'private-patch', log: 'raw-output', ledger: 'raw-ledger', job: 'private-job', root: 'private-chain' };
  f.put('rules.json', { events: [{ ...extra, t: at }], drafts: [{ ...rule('空值', '不要暴露 ' + secret, 'redline'),
    verify: 'check --token ' + token, repo: 'worker:demo', t: at, status: 'pending', why: 'private-note', id: 'a',
    evidence: [extra], ...extra }], rules: [{ ...rule('旧规矩', '先检查空值'), id: 'b', repo, status: 'retired' }] });
  f.put('lessons.json', { [repo]: [{ ...lesson('日期', '用本地日期，联系 person@example.org'), ...extra, t: at,
    id: 'l', key: 'raw-key', ev: [extra], files: [root + '\\lib\\day.js', 'D:\\elsewhere\\account.txt', '/tmp/private-x'],
    scope: { dirs: [root + '\\lib'], exts: ['.js'], platform: 'win32', account: extra.account } }] });
  f.put('config.json', { verify: { [repo]: 'node "' + root + '\\run test.js" API_KEY=never-export' }, ...extra });
  f.put('locks.json', { [repo]: ['tests/sample.test.js'], [f.local]: ['other.js'] });
  f.causeRows([{ ...cause(at), id: 'verify:1', ...extra, repo, symptom: '在 \x60' + root + '\\lib\\day.js\x60 跨月统计失败，Bearer abc12345678',
    fix: '根因是月份偏移，以后先取整，密码：private-pass', files: ['src\\app.js', root + '\\lib\\day.js', '../outside', '/home/foo/bar'] },
    { ...cause(at, '其他项目'), repo: f.local, id: 'unrelated' }]);
  f.boot(); await f.hello(root);
  const { file, masked } = await f.download(repo);
  assert.deepEqual(Object.keys(file), Object.keys(pack()));
  assert.equal(file.v, 1); assert.equal(file.kind, 'loop.memory'); assert.equal(file.repo, 'demo'); assert.equal(file.exportedAt, at);
  const text = JSON.stringify(file);
  assert.doesNotMatch(text, /personal-login|raw-|private-|worker|Alice|My App|never-export|other\.js|其他项目|example|abc123|\/tmp|\/home|elsewhere|outside|credentials|evidence|loopdata|ledger|patch|redlines/);
  assert.ok(!text.includes(secret) && !text.includes(token));
  assert.deepEqual(file.lessons[0].files, ['lib/day.js']);
  assert.deepEqual(file.lessons[0].scope, { dirs: ['lib'], exts: ['.js'], platform: 'win32' });
  assert.deepEqual(file.verify, ['node "run test.js" [已打码]']);
  assert.deepEqual(file.rootcause[0].files, ['src/app.js', 'lib/day.js']);
  assert.match(file.rootcause[0].symptom, /lib\/day\.js.*跨月统计失败/);
  assert.match(file.rootcause[0].fix, /根因是月份偏移/);
  assert.equal(masked, 6); // 包含旧教训已经遮掉的邮箱
  assert.equal((text.match(/已打码/g) || []).length, 6);
  assert.ok((await f.preview(repo, file)).rows.every(x => x.state === 'same'));
  assert.ok(f.read('rules.json').drafts[0].text.includes(secret));
});

test('按目录末级导出全部根因，换到另一仓库逐项确认，原月份不变，检索仍走 B', async t => {
  const f = fixture(t), at = f.state.at - 40 * 864e5;
  f.causeRows(Array.from({ length: 130 }, (_, i) => ({ ...cause(at, '跨月 ' + i), id: String(i), repo: f.local,
    files: [path.join(f.cwd, 'lib/day.js')], fix: '修好 ' + path.join(f.cwd, 'lib/day.js') })));
  f.boot(); await f.hello();
  const { file } = await f.download(f.local);
  assert.equal(file.repo, 'project'); assert.equal(file.rootcause.length, 130);
  assert.equal(file.rootcause[0].fix, '修好 lib/day.js');
  const p = await f.preview(f.repo, file);
  assert.equal(p.rows.length, 130);
  assert.equal((await f.page(f.repo)).lessons.length, 0);
  assert.deepEqual(await f.confirm(p, [0, 110]), { written: 2 });
  const rows = (await f.ok('rootcause', null, 'console', { repo: f.repo, only: '1' })).list;
  assert.equal(rows.length, 2); assert.ok(rows.every(r => r.repo === f.repo && r.t === at && !r.job && !r.root));
  assert.deepEqual(rows.map(r => r.symptom).sort(), ['跨月 0', '跨月 110']);
  assert.equal((await f.download(f.local)).file.rootcause.length, 130);
  assert.equal(fs.readdirSync(f.file('rootcause')).length, 1);
  assert.equal((await f.preview(f.repo, file)).rows.filter(x => x.state === 'same').length, 2);
});

test('逐条区分新增、相同、冲突，仅落所选项。导入规矩绝不直接生效，教训标记 import', async t => {
  const f = fixture(t), { at } = f.state, repo = f.local;
  f.put('rules.json', { events: [], drafts: [], rules: [{ ...rule(), id: 'a', repo, status: 'active', effectiveAt: at, lessonRepo: repo }] });
  f.put('lessons.json', { [repo]: [{ ...lesson(), id: 'l1', t: at }, { id: 'a', pinned: true, t: at, text: rule().text, title: rule().title }] });
  f.put('locks.json', { [repo]: ['tests/a.js'] });
  f.put('config.json', { verify: { [repo]: 'npm test' } });
  f.boot();
  const incoming = pack({ rules: [rule(), rule('防空值', '改为直接跳过空值'), rule('标注平台', '先说明适用平台', 'practice')],
    lessons: [lesson(), lesson('跨月', '修改日历计算后再检查闰年'), lesson('缓存', '写完后主动清空缓存')],
    verify: ['node --test'], locks: ['tests/a.js', 'tests/b.js'], rootcause: [cause(at)] });
  const before = ['lessons', 'rules', 'locks', 'config'].map(k => f.read(k + '.json'));
  const p = await f.preview(repo, incoming);
  assert.deepEqual(p.rows.map(x => x.state), ['same', 'conflict', 'new', 'same', 'conflict', 'new', 'conflict', 'same', 'new', 'new']);
  assert.equal(p.rows[1].current.text, rule().text); assert.equal(p.rows[4].current.text, lesson().text);
  assert.equal(p.rows[6].current, 'npm test');
  assert.deepEqual(['lessons', 'rules', 'locks', 'config'].map(k => f.read(k + '.json')), before);
  assert.ok(!fs.existsSync(f.file('rootcause')));
  f.state.at += 1000; // 在用规则的生效天数会随时间变，这不应让预览失效
  await f.confirm(p, [1, 4, 5, 8]);
  const d = await f.page(repo);
  assert.equal(d.drafts.length, 1); assert.equal(d.rules.length, 1);
  const [draft] = d.drafts;
  assert.equal(draft.status, 'pending'); assert.equal(draft.repo, repo); assert.ok(draft.external);
  assert.equal(draft.text, incoming.rules[1].text);
  assert.deepEqual(d.locks, ['tests/a.js', 'tests/b.js']);
  assert.equal(f.api.cfg().verify[repo], 'npm test'); assert.equal((await f.download(repo)).file.rootcause.length, 0);
  const imported = d.lessons.filter(x => x.src === 'import');
  assert.equal(imported.length, 2); assert.ok(imported.every(x => x.external && !x.pinned && x.repo === repo));
  assert.ok(d.lessons.some(x => x.id === 'l1' && x.text === lesson().text));
  assert.deepEqual(await f.ok('lessons', { action: 'forget', id: 'already-gone' }, 'mcp'), { ok: false });
  // 主控不能靠删常驻条目间接停用已同意的规矩：拒绝且规矩、常驻条目原样
  const [denied, why] = await f.call('lessons', { action: 'forget', id: 'a' }, 'mcp');
  assert.equal(denied, 403); assert.match(why.error, /控制台窗口/);
  assert.ok((await f.page(repo)).rules.some(r => r.id === 'a' && r.status === 'active'));
  assert.ok(f.read('lessons.json')[repo].some(x => x.id === 'a' && x.pinned));
  assert.equal((await f.download(repo)).file.lessons.length, 3); // 常驻的那句只随规则传输
  const again = await f.preview(repo, incoming);
  assert.equal(again.rows[1].state, 'same'); assert.equal(again.rows[4].state, 'same');
  await f.confirm(again, [6]);
  assert.equal(f.read('config.json').verify[repo], 'node --test');
  await f.action({ action: 'rule-approve', id: draft.id });
  const approved = await f.page(repo);
  assert.ok(approved.rules.some(r => r.id === draft.id && r.status === 'active'));
  const pin = approved.lessons.find(x => x.id === draft.id);
  assert.ok(pin.pinned);
  await f.action({ action: 'lesson-forget', id: pin.id, fp: pin.fp });
  assert.ok((await f.page(repo)).rules.some(r => r.id === draft.id && r.status === 'retired'));
});

const lockFile = 'tests/check.test.js';
async function claim(f, job) {
  if (job.status === 'awaiting-start') {
    const detail = await f.ok('job', null, 'console', { id: job.id });
    const specHash = require('../node-proto.js').specHash(detail.start);
    await f.action({ action: 'node-approve', id: job.id, specHash });
  }
  const [spec] = (await f.post('poll', { running: [] })).jobs;
  assert.equal(spec?.id, job.id);
  return spec;
}
async function approve(f, spec) {
  const result = fixtureResult(spec);
  if (spec.verify) result.verifies = [{ at: 1, code: 0, out: 'ok' }];
  await f.post('result', result);
  const { id, sha256 } = result;
  assert.equal((await f.action({ action: 'approve', id, sha256 })).status, 'applying');
  assert.equal((await f.post('poll', { running: [] })).apply[0].id, id);
  return result;
}
async function applyResult(f, { id, attempt }, conflict = false) {
  await f.post('applied', { id, attempt, ...(conflict ? { ok: false, error: '合入冲突', conflict } : { ok: true, commit: 'a'.repeat(40) }) });
}

for (const loop of [false, true]) test((loop ? '回环' : 'VPS') + '节点实际合入才登记，跨重启可手选重用，不选不带，失败与无锁单不覆盖', async t => {
  const f = fixture(t, loop);
  f.boot(); await f.hello();
  const b = { node: f.node, project: 'demo', executor: 'codex', model: 'gpt-5-codex', mode: 'write', prompt: '加校验',
    verify: 'npm test', pre_review: false, batch: false, needs_approval: true };
  const last = project => f.ok('memory', null, 'console', { locks: 1, node: f.node, project: project || 'demo' });
  const send = async extra => {
    const work = f.call('jobs', { ...b, ...extra });
    if (extra.lock) {
      // 真实节点的「检查锁文件」问答。轮询有界，不依赖机器快慢或端口。
      const check = await Promise.race([work.then(([code, err]) => { throw Error(code + ' ' + err.error); }), (async () => {
        for (let i = 0; i < 80; i++) {
          await new Promise(resolve => setImmediate(resolve));
          const r = await f.post('poll', { running: [] });
          if (r.lockChecks?.length) return r.lockChecks[0];
        }
        throw Error('节点没收到检查请求');
      })()]);
      assert.deepEqual(check.lock, extra.lock); assert.equal(check.project, 'demo');
      await f.post('lock-check', { id: check.id, missing: '' });
    }
    const [status, job] = await work;
    assert.equal(status, 200, job.error);
    const spec = await claim(f, job);
    assert.deepEqual(spec.lock, extra.lock);
    return approve(f, spec);
  };
  const lock = [lockFile];
  const template = await f.ok('templates', { ...b, action: 'save', name: '已有手动锁的模板', lock });
  assert.deepEqual(template.job.lock, lock);
  assert.equal(template.job.lockRepo, undefined);
  assert.deepEqual((await last()).locks, []);
  const first = await send({ lock });
  assert.equal(f.read('locks.json'), null); assert.deepEqual((await last()).locks, []);
  await applyResult(f, first);
  assert.deepEqual(f.read('locks.json'), { [f.repo]: lock });
  f.boot(); await f.hello();
  const saved = await last();
  assert.deepEqual(saved.locks, lock);
  assert.deepEqual((await last('other')).locks, []);
  assert.deepEqual((await f.download(f.repo)).file.locks, lock);
  assert.deepEqual((await f.page(f.node + ':demo')).locks, lock);
  await applyResult(f, await send({}));
  assert.deepEqual((await last()).locks, lock);
  await applyResult(f, await send({ lock: ['lib/date.test.js'] }), true);
  assert.deepEqual((await last()).locks, lock);
  for (const change of [{ project: 'other' }, { lock: ['tests/else.js'] }]) {
    const [code, data] = await f.call('jobs', { ...b, lockRepo: saved.repo, lock: saved.locks, ...change });
    assert.equal(code, 400); assert.match(data.error, /仓库或测试锁/);
  }
  await applyResult(f, await send({ lockRepo: saved.repo, lock: saved.locks }));
  await applyResult(f, await send({ lock: ['lib/last.test.js'] }));
  assert.deepEqual(f.read('locks.json'), { [f.repo]: ['lib/last.test.js'] });
});

test('导入的红线和测试仍需窗口同意、派单、合入。旧节点名导出的文件可以改选新仓库', async t => {
  const f = fixture(t);
  f.put('rules.json', { events: [], drafts: [], rules: ['redline', 'test'].map((form, i) => ({
    ...rule(form, '为缺失字段补检查', form), id: String(i), repo: 'previous:api', status: 'retired',
    ...(form === 'redline' && { verify: 'node --test' }) })) });
  f.boot(); await f.hello();
  const source = (await f.page('previous:api')).repo;
  assert.equal(source, normRepo('previous:api'));
  const { file } = await f.download(source);
  assert.equal(file.repo, 'api');
  assert.doesNotMatch(JSON.stringify(file), /previous|worker|node:|retired/);
  await f.confirm(await f.preview(f.repo, file));
  const d = await f.page(f.repo);
  assert.deepEqual(d.rules, []); assert.equal(d.drafts.length, 2);
  assert.deepEqual(f.api._t.jobs(), []);
  for (const r of d.drafts) {
    assert.equal(r.repo, f.repo); assert.equal(r.status, 'pending');
    const accepted = await f.action({ action: 'rule-approve', id: r.id, executor: 'codex' });
    assert.equal(accepted.status, 'landing');
    const spec = await claim(f, { id: accepted.job });
    assert.equal(spec.project, 'demo');
    assert.match(spec.prompt, r.form === 'redline' ? /redlines\.json.*[\s\S]*node --test/ : /加一个测试/);
    const ack = await approve(f, spec);
    const state = async () => (await f.page(f.repo)).rules.find(x => x.id === r.id).status;
    assert.equal(await state(), 'landing');
    await applyResult(f, ack);
    assert.equal(await state(), 'active');
  }
  assert.equal((await f.page(source)).rules.length, 2);
});

test('导出、预览、写入都要窗口签名，文件、落点、勾选项、草稿操作、教训指纹都不能掉包', async t => {
  const f = fixture(t), id = f.local;
  f.boot(); await f.hello();
  const file = pack({ lessons: [lesson()], rules: [rule()] });
  const preview = { action: 'memory-preview', id, values: { file } };
  const p = await f.preview(id, file);
  const submit = { action: 'memory-import', id, values: { token: p.token, selected: [0] } };
  for (const route of ['memory', 'rules', 'lessons', 'rootcause']) assert.equal(tiers['GET /flow/' + route], 'pc');
  for (const route of ['memory', 'rules', 'lessons', 'window-action']) assert.equal(tiers['POST /flow/' + route], 'pc');
  for (const src of ['client', 'mcp', 'feishu', 'relay', 'phone']) {
    const [code] = await f.call('memory', null, src);
    assert.equal(code, 403, src);
  }
  for (const b of [{ action: 'memory-export', id }, preview, submit]) {
    assert.equal(actionPath(b.action), '/flow/memory');
    for (const src of ['console', 'client', 'mcp', 'feishu', 'relay', 'phone']) {
      assert.equal((await f.call('memory', { ...b, by: 'you' }, src))[0], 403, src);
    }
    assert.equal((await f.call('window-action', { ...f.sign(b), id: f.repo }, 'client'))[0], 403);
  }
  const changed = { ...f.sign(preview), values: { file: { ...file, verify: ['run-other'] } } };
  assert.equal((await f.call('memory', changed))[0], 403);
  assert.equal((await f.call('memory', { ...f.sign(submit), values: { ...submit.values, selected: [0, 1] } }))[0], 403);
  const otherKey = testWindow(f.conf);
  assert.equal((await f.call('memory', otherKey(submit)))[0], 409);
  assert.equal((await f.call('memory', f.sign({ ...submit, id: f.repo })))[0], 409);
  assert.equal(f.read('rules.json'), null);
  const signed = f.sign(submit);
  assert.equal((await f.call('memory', signed))[0], 200);
  assert.equal((await f.call('memory', signed))[0], 403);
  assert.equal((await f.call('memory', f.sign(submit)))[0], 409);
  const d = await f.page(id);
  assert.equal(d.lessons.length, 0);
  assert.ok((await f.ok('summary')).needs.some(n => n.kind === 'rules'));
  assert.ok(!(await f.ok('summary', null, 'relay')).needs.some(n => n.kind === 'rules'));
  const approve = { action: 'rule-approve', id: d.drafts[0].id };
  assert.equal((await f.call('rules', approve))[0], 403);
  assert.equal((await f.call('rules', { ...f.sign(approve), executor: 'other' }))[0], 403);
  await f.action(approve);
  const pin = (await f.page(id)).lessons[0];
  const forget = { action: 'lesson-forget', id: pin.id, fp: pin.fp };
  assert.equal((await f.call('lessons', forget))[0], 403);
  assert.equal((await f.call('lessons', { ...f.sign(forget), fp: '' }))[0], 403);
  for (const name of ['lessons.json', 'rules.json', 'config.json', 'locks.json', 'locks.json.2.5.tmp']) {
    assert.throws(() => checkKeyWrite(f.conf, f.dir, name), { status: 403 });
  }
});

test('窗口代理拒绝 CLI 和伪造窗口头，实际请求重签并经 window-action 转发', async t => {
  const f = fixture(t);
  f.boot();
  const code = fs.readFileSync(require.resolve('../../local/server.js'), 'utf8'), start = code.indexOf('async function proxyAgent(');
  let forwarded;
  const proxy = require('node:vm').runInNewContext(code.slice(start, code.indexOf('let lastSeen =', start)) + '\nproxyAgent', {
    tun: { remote: {} }, auth: { cli: r => r.cli, authorized: r => r.authorized }, Buffer,
    actionPath, signer: { sign: b => f.sign(b).windowProof }, bulk: { up: false }, cfg: { local: { agent: 3920 } }, keepAlive: false,
    json: (res, status) => status, http: { request(opts) { return { on() {}, end(data) { forwarded = { opts, body: JSON.parse(data) }; } }; } },
  });
  async function send(body) {
    const req = { method: 'POST', headers: { 'x-vpsc-window': '1' } }, route = actionPath(body.action);
    forwarded = null;
    for (const extra of [{ cli: true, authorized: true }, { authorized: false }]) {
      assert.equal(await proxy({ ...req, ...extra }, {}, route, null, { ...body }), 403);
      assert.equal(forwarded, null);
    }
    await proxy({ ...req, authorized: true }, {}, route, null, { ...body });
    assert.equal(forwarded.opts.path, '/flow/window-action');
    assert.equal(forwarded.opts.headers['x-vpsc-window'], undefined);
    return f.ok('window-action', forwarded.body, 'client');
  }
  const id = f.local;
  const p = await send({ action: 'memory-preview', id, values: { file: pack({ lessons: [lesson()], rules: [rule()] }) } });
  await send({ action: 'memory-import', id, values: { token: p.token, selected: [0, 1] } });
  const d = await f.page(id);
  await send({ action: 'rule-decline', id: d.drafts[0].id, note: '不适用' });
  await send({ action: 'lesson-forget', id: d.lessons[0].id, fp: d.lessons[0].fp });
  const exported = await send({ action: 'memory-export', id });
  assert.deepEqual(exported.file.rules, []); assert.deepEqual(exported.file.lessons, []);
});

test('坏文件、陌生版本、额外字段、超大文件、越界路径和过期根因逐一说明原因，不落盘', async t => {
  const f = fixture(t), id = f.local, row = cause(f.state.at);
  f.boot();
  const bad = [
    [null, /loop\.memory/], [[], /loop\.memory/], [{}, /loop\.memory/], [pack({ kind: 'loop.data' }), /loop\.memory/],
    [pack({ v: 2 }), /版本/], [pack({ repo: '../try' }), /仓库名/], [pack({ exportedAt: null }), /时间/],
    [pack({ ledger: true }), /未知字段/], [pack({ rules: null }), /规矩/],
    [pack({ rules: [{ ...rule(), status: 'active' }] }), /规矩/], [pack({ rules: [{ ...rule(), keywords: [] }] }), /关键词/],
    [pack({ lessons: [{ ...lesson(), pinned: true }] }), /教训/], [pack({ lessons: [{ ...lesson(), text: '' }] }), /教训/],
    [pack({ lessons: [{ ...lesson(), scope: { dirs: [], exts: ['.js'], platform: 'unknown' } }] }), /范围/],
    [pack({ verify: ['one', 'two'] }), /验收命令/], [pack({ verify: ['check\0more'] }), /验收命令/],
    [pack({ verify: ['echo ' + '🐈'.repeat(250)] }), /验收命令/], [pack({ lessons: [lesson('坏字符', '\ud800')] }), /教训/],
    [pack({ rootcause: [{ ...row, fix: '🐈'.repeat(151) }] }), /修法/],
    ...['/etc/private', 'a/../b', 'C:/x', '\\\\host\\share', 'a//b', '~/secret'].map(p => [pack({ locks: [p] }), /相对路径/]),
    [pack({ rootcause: [{ ...row, files: ['/a/b'] }] }), /相对路径/], [pack({ rootcause: [{ ...row, t: 1 }] }), /12 个月/],
    [pack({ rootcause: [{ ...row, category: 'anything' }] }), /类别/], [pack({ rootcause: [{ ...row, log: 'stolen' }] }), /未知字段/],
    [pack({ lessons: [lesson('超大', '中'.repeat(memory.LIMIT / 3))] }), /过大/, 413],
  ];
  for (const [file, reason, expected = 400] of bad) {
    const [code, data] = await f.call('memory', f.sign({ action: 'memory-preview', id, values: { file } }));
    assert.equal(code, expected, data.error); assert.match(data.error, reason);
  }
  for (const name of ['lessons.json', 'rules.json', 'rootcause', 'locks.json', 'config.json']) assert.equal(fs.existsSync(f.file(name)), false, name);
});

test('不凭客户端文件直接写。空选、错选、重复、已存在、过期及预览后本地又改过都拒绝', async t => {
  const f = fixture(t), id = f.local, file = pack({ rules: [rule(), rule()] });
  f.boot();
  const p = await f.preview(id, file);
  assert.deepEqual(p.rows.map(r => r.state), ['new', 'same']);
  const send = values => f.call('memory', f.sign({ action: 'memory-import', id, values }));
  assert.equal((await send({ file, selected: [0] }))[0], 409);
  for (const selected of [null, [], [1], [-1], [0, 2], [0, 0], [0.1], ['0']])
    assert.equal((await send({ token: p.token, selected }))[0], 400);
  const values = { token: p.token, selected: [0] };
  await f.action({ action: 'lesson-add', id, values: { text: lesson().text } });
  assert.equal((await send(values))[0], 409);
  const fresh = await f.preview(id, file);
  f.state.at += 10 * 60000;
  assert.equal((await send({ ...values, token: fresh.token }))[0], 409);
  assert.equal(f.read('rules.json'), null);
});

test('导入的锁和教训超出原有限额时保留已有数据，规矩、命令和根因也不提前写', async t => {
  const f = fixture(t), id = f.local;
  const rows = Array.from({ length: 30 }, (_, i) => ({ ...lesson('标题' + i), id: 'l' + i, t: f.state.at }));
  f.put('lessons.json', { [id]: rows });
  const locks = Array.from({ length: 20 }, (_, i) => 'lib/' + i + '.test.js');
  f.put('locks.json', { [id]: locks });
  f.boot();
  for (const [data, reason] of [[{ lessons: [lesson()] }, /30 条/], [{ locks: ['tests/extra.js'] }, /20 个/]]) {
    const p = await f.preview(id, pack({ ...data, rules: [rule()], verify: ['npm test'], rootcause: [cause(f.state.at)] }));
    const values = { token: p.token, selected: p.rows.map(r => r.index) };
    const [code, reply] = await f.call('memory', f.sign({ action: 'memory-import', id, values }));
    assert.ok([400, 409].includes(code)); assert.match(reply.error, reason);
    assert.equal(f.read('rules.json'), null); assert.equal(f.read('config.json'), null);
    assert.deepEqual(f.read('locks.json')[id], locks); assert.deepEqual(f.read('lessons.json')[id], rows);
    assert.equal(fs.existsSync(f.file('rootcause')), false);
  }
});

test('正文里的引号、空格路径、命令行账号、私钥块和行内补丁统一过滤，保留可迁移的修法', async t => {
  const f = fixture(t), root = 'C:\\Users\\Alice May Smith\\proj', repo = f.repo;
  const texts = [
    ['命令', 'node --user PrivateUser --key passphrase --account 账号名 --password=p@ss'],
    ['路径', '修好 ' + root + '\\src\\fix.js:3:1，复查 \x60' + root + '\\lib\\a b.js\x60'],
    ['路径二', '在 C:\\Users\\Other Smith\\Private\\a.js 失败，见 \\\\private-host\\secret\\a.js'],
    ['凭证', 'API_KEY="hidden\\"suffix" 密码是密文，账号：私有名。key=plainsecret'],
    ['设备', '设备 lr1_' + 'x'.repeat(43) + '，节点 gsk_' + 'y'.repeat(25) + '，node:private-machine/demo'],
    ['网络', 'ssh://private@box/app 或 https://localhost/dashboard?unusual=hidden'],
    ['补丁', '处理重试 diff --git a/private.diff b/private.diff\n+private-code'],
    ['私钥', '-----BEGIN OPENSSH PRIVATE KEY-----\nprivate-key-body\n-----END OPENSSH PRIVATE KEY-----'],
    ['控制面', '敏感字样 another-private-credential'],
    ['相邻参数', 'node ' + root + '\\runner.js --cwd=/home/Private/secret.js && cat /Users/Other May Smith/a.js'],
    ['连续命令', root + '\\runner.js&&D:\\Users\\Alice\\secret.js|' + root + '\\next.cmd'],
    ['文件地址', 'file:///C:/Users/Alice%20May%20Smith/proj/lib/ok.js file://private-host/Users/Private/setup'],
    ['相对越界', '读取 ../../private/settings.ini 或 ~private/app.conf'],
  ];
  f.put('rules.json', { events: [], rules: [], drafts: texts.map(([title, text], i) =>
    ({ ...rule(title, text), t: f.state.at, id: String(i), status: 'pending', repo })) });
  f.boot({ boardSecret: s => s.includes('another-private-credential') });
  await f.hello(root);
  const result = await f.download(repo), all = JSON.stringify(result.file);
  assert.doesNotMatch(all, /private|Smith|Alice|Users|passphrase|p@ss|账号名|hidden|suffix|密文|私有名|plainsecret|lr1_|gsk_|diff --git|BEGIN OPENSSH|dashboard/i);
  assert.match(result.file.rules[1].text, /src\/fix\.js:3:1.*lib\/a b\.js/);
  assert.match(result.file.rules[4].text, /demo/);
  assert.equal(result.file.rules[9].text, 'node runner.js --cwd=[已打码] && cat [已打码]');
  assert.equal(result.file.rules[10].text, 'runner.js&&[已打码]|next.cmd');
  assert.equal(result.file.rules[11].text, 'lib/ok.js [已打码]');
  assert.equal(result.file.rules[12].text, '读取 [已打码] 或 [已打码]');
  assert.equal(result.masked, all.split('[已打码]').length - 1);
  assert.ok((await f.preview(repo, result.file)).rows.every(r => r.state === 'same'));
});

test('文件来自别处也先打码，预览时不清理别的记录，回传文本不能替换服务器确认的内容', async t => {
  const f = fixture(t), id = f.local;
  const old = { id: 'old', repo: id, t: f.state.at - 91 * 864e5, reason: '旧事件' };
  f.put('rules.json', { events: [old], rules: [], drafts: [] });
  f.boot();
  f.causeRows([{ ...cause(f.state.at - 460 * 864e5), repo: id, id: 'old' }]);
  const source = pack({ lessons: [lesson('复查', '复查失败 password=private-text')], verify: ['node /home/alice/foo.js'] });
  const p = await f.preview(id, source);
  assert.equal(p.masked, 2);
  assert.doesNotMatch(JSON.stringify(p), /private-text|alice/);
  assert.deepEqual(f.read('rules.json').events, [old]); assert.equal(fs.readdirSync(f.file('rootcause')).length, 1);
  p.rows[0].item.text = '不能直接修改服务器缓存';
  await f.confirm(p, [0]);
  assert.equal(f.read('lessons.json')[id][0].text, '复查失败 [已打码]');
  assert.equal(f.read('config.json'), null);
});

test('回环从会话目录定位已登记项目，拒绝落到未登记项目，不接受节点名作为本机路径', async t => {
  const f = fixture(t, true);
  f.boot(); await f.hello();
  assert.equal((await f.page(f.cwd)).repo, f.repo);
  const [code, data] = await f.call('memory', f.sign({ action: 'memory-preview', id: 'node:unknown/demo', values: { file: pack() } }));
  assert.equal(code, 400); assert.match(data.error, /已登记/);
  assert.equal((await f.call('memory', null, 'console', { locks: 1, cwd: f.repo }))[0], 400);
});

test('损坏的锁登记说明原因并保留文件；正常登记用规范化目录，未合入、已撤销、重考均不覆盖', async t => {
  const f = fixture(t);
  const bad = { [f.local]: 'tests/all' };
  f.put('locks.json', bad);
  const create = () => memory({ DIR: f.dir });
  let mod = create();
  const j = { cwd: f.cwd + path.sep, lock: ['tests/one.js'], status: 'applied' };
  assert.throws(() => mod.applied(j), /locks\.json/);
  assert.deepEqual(f.read('locks.json'), bad);
  f.put('locks.json', {}); mod = create();
  mod.applied(j);
  for (const fields of [{ status: 'awaiting' }, { reverted: true }, { exam: true }, { status: 'failed' }])
    mod.applied({ ...j, lock: ['tests/else.js'], ...fields });
  assert.deepEqual(f.read('locks.json'), { [f.local]: j.lock });
  f.boot();
  assert.deepEqual((await f.ok('memory', null, 'console', { cwd: f.cwd, locks: 1 })).locks, j.lock);
});

test('回环只对本机已有且来源明确的相同文字沿用来源，文件不能冒充本机或让主控撤回导入的草稿', async t => {
  const f = fixture(t, true), source = target(f.node, 'other');
  f.put('rules.json', { events: [], drafts: [], rules: [{ ...rule('日期校验', '缺日期时跳过', 'redline'), verify: 'npm test',
    id: 'clean', repo: source, status: 'active', effectiveAt: f.state.at, external: false }] });
  f.put('lessons.json', { [source]: [{ ...lesson(), id: 'clean', t: f.state.at, external: false }] });
  f.boot(); await f.hello();
  const { file } = await f.download(source);
  file.rules.push({ ...file.rules[0], verify: 'run other' });
  file.lessons.push({ ...file.lessons[0], text: '修改后的文字' });
  const p = await f.preview(f.repo, file);
  assert.deepEqual(p.rows.map(r => r.state), ['new', 'conflict', 'new', 'conflict']);
  assert.ok(p.rows[1].inFile && p.rows[3].inFile);
  await f.confirm(p, [0, 1, 2, 3]);
  const d = await f.page(f.repo);
  assert.deepEqual(d.lessons.map(x => [x.src, x.external]), [['import', false], ['import', true]]);
  const [local, unknown] = d.drafts;
  assert.ok(!local.external && unknown.external);
  assert.notEqual((await f.call('rule-drafts', { action: 'withdraw', id: local.id, via: '导入' }, 'mcp'))[0], 200);
  const [code, error] = await f.call('window-action', f.sign({ action: 'rule-approve', id: unknown.id }), 'client');
  assert.notEqual(code, 200);
  assert.match(error.error, /外部来源.*工程记忆/);
  assert.deepEqual(f.api._t.jobs(), []);
  const approved = await f.action({ action: 'rule-approve', id: local.id });
  const spec = await claim(f, f.api._t.jobs().find(j => j.id === approved.job));
  assert.match(spec.prompt, /npm test/);
  assert.doesNotMatch(spec.prompt, /修改后的文字|run other/);
  await applyResult(f, await approve(f, spec));
  assert.equal((await f.page(f.repo)).rules.find(r => r.id === local.id).status, 'active');
});

test('预览后若磁盘上的某个目标文件损坏，拒绝整次导入，保留原件和其他库', async t => {
  for (const name of ['rules.json', 'lessons.json', 'config.json', 'locks.json']) {
    const f = fixture(t);
    f.boot();
    const file = pack({ rules: [rule()], lessons: [lesson()], locks: ['tests/basic.js'], verify: ['node --test'],
      rootcause: [cause(f.state.at)] });
    const p = await f.preview(f.local, file);
    fs.writeFileSync(f.file(name), '{"unfinished":');
    const [status, data] = await f.call('memory', f.sign({ action: 'memory-import', id: f.local,
      values: { token: p.token, selected: p.rows.map(r => r.index) } }));
    assert.equal(status, 409);
    assert.ok(data.error.includes(name));
    assert.equal(fs.readFileSync(f.file(name), 'utf8'), '{"unfinished":');
    for (const other of ['rules.json', 'lessons.json', 'config.json', 'locks.json', 'rootcause'])
      if (other !== name) assert.ok(!fs.existsSync(f.file(other)), other);
  }
});

for (const loop of [false, true]) test((loop ? '回环' : 'VPS') + '迁移到新项目并重启后，下张写单使用相对验收命令，测试锁仍须手选', async t => {
  const f = fixture(t, loop), old = target(f.node, 'other');
  const verify = 'node "' + path.join(f.home, 'scripts', 'check.js') + '"', cmd = 'node "scripts/check.js"';
  f.put('config.json', { verify: { [old]: verify } });
  f.put('locks.json', { [old]: [lockFile] });
  f.boot(); await f.hello();
  const { file } = await f.download(old);
  assert.equal(file.repo, 'other');
  assert.deepEqual(file.verify, [cmd]);
  assert.deepEqual(file.locks, [lockFile]);
  await f.confirm(await f.preview(f.repo, file));
  assert.equal(f.api._t.jobs().length, 0);
  f.boot(); await f.hello();
  const d = await f.page(f.repo);
  assert.deepEqual(d.verify, [cmd]);
  assert.deepEqual(d.locks, [lockFile]);
  assert.equal(f.api.cfg().verify[old], verify);
  const job = await f.ok('jobs', { node: f.node, project: 'demo', executor: 'codex', mode: 'write',
    model: 'gpt-5-codex', prompt: '调整日期显示', pre_review: false, batch: false, needs_approval: true });
  const spec = await claim(f, job);
  assert.equal(spec.verify, cmd);
  assert.equal(spec.lock, undefined);
  await applyResult(f, await approve(f, spec));
  assert.ok((await f.preview(f.repo, file)).rows.every(r => r.state === 'same'));
});
