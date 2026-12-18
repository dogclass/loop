'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const flow = require('../flow.js');
const { testWindow } = require('./fixtures/window.js');
const { readJson, writeJson } = require('../jsonfile.js');
const H = 3600e3;
function fixture(t, loop = false) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sched-test-')), conf = path.join(home, 'conf'), dir = path.join(conf, 'flow');
  fs.mkdirSync(dir, { recursive: true });
  let now = Date.parse('2026-12-07T02:00Z');
  t.mock.method(Date, 'now', () => now);
  const observed = { '2026-12-05': 24 * H, '2026-12-06': 24 * H };
  writeJson(path.join(dir, 'node-presence.json'), { observed, nodes: Object.fromEntries(['away','local-pc','vps'].map(n => [n, { since: '2026-12-05', online: {} }])) });
  const f = flow({ HOME: home, CONF_DIR: conf, localControl: loop, edition: loop ? 'loop' : 'personal' }, { noTimers: true, offlineExecutors: true, now: () => now });
  t.after(async () => {
    f._t.saveNow(); f.nodes.flushPresence();
    await fs.promises.rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const sign = testWindow(conf);
  const call = (p, b, source = 'console', query) => f.handle(p, b ? 'POST' : 'GET', new URLSearchParams(query), () => b, source);
  const hello = (name, more) => f.nodes.handle(name, '/node/hello', { node: name, v: 1, version: 'test', requiresApproval: loop,
    platform: 'linux', sandboxed: 'bwrap', tags: ['demo'], concurrency: 1, executors: [{ id: 'cursor' }],
    projects: [{ id: 'demo', label: 'demo', path: '/project' }], ...more });
  const job = (node, more) => call('/flow/jobs', { node, project: 'demo', executor: 'cursor', mode: 'read', prompt: '检查', model: 'demo', account: 'fixture', ...more });
  return { f, conf, dir, call, sign, hello, job, advance: ms => { now += ms; } };
}

for (const loop of [false, true]) test((loop ? '回环' : 'VPS') + '档位动作须窗口来源与有效签名，绑定 name 和 weight', async t => {
  const { f, conf, dir, call, sign } = fixture(t, loop);
  const name = loop ? 'local-pc' : 'worker';
  await f.nodes.register({ action: 'add', name });
  const b = { action: 'node-weight', name, weight: 'less' };
  const post = (body, source) => call('/flow/nodes', body, source);
  for (const source of ['client','mcp','feishu']) assert.equal((await post(sign(b), source))[0], 403);
  for (const body of [b, { ...sign(b), weight: 'prefer' }, { ...sign(b), name: 'elsewhere' }]) assert.equal((await post(body))[0], 403);
  for (const change of [{ weight: 'loud' }, { name: 'missing' }]) assert.equal((await post(sign({ ...b, ...change })))[0], 400);
  const signed = sign(b);
  assert.equal((await post(signed))[0], 200); assert.equal((await post(signed))[0], 403);
  assert.equal(f.nodes.describe(name).weight, 'less');
  const n = (await call('/flow/nodes'))[1].list.find(n => n.name === (loop ? 'local-pc' : 'vps'));
  assert.equal(n.oftenOffline, false);
  const config = () => readJson(path.join(dir, 'config.json')).nodeWeights;
  assert.equal(config()[name], 'less');
  if (loop) {
    const settings = require('../../local/node-config.js');
    settings.save(conf, { ...settings.defaults(), name });
    const local = require('../../local/node-console.js').controller(conf, () => 0, async (route, req) => {
      const [code, reply] = await call(route, sign(req));
      if (code !== 200) throw Error(reply.error);
      return reply;
    }, { loop: true });
    assert.deepEqual(await local.action({ action: 'node-weight', weight: 'manual' }), { name, weight: 'manual' });
    await assert.rejects(local.action({ action: 'node-weight', weight: '?' }));
    await assert.rejects(local.action({ action: 'node-weight', weight: 'less', name: 'other' }));
  } else {
    assert.equal((await post(sign({ action: 'remove', name })))[0], 200);
    assert.equal(config()[name], undefined);
    assert.equal(readJson(path.join(dir, 'node-presence.json')).nodes[name], undefined);
  }
});

test('标签排序矩阵覆盖满载、四档和历史，显式派单可用 manual', async t => {
  const { f, sign, call, hello, job } = fixture(t);
  for (const n of ['away','alpha','backup','unsafe']) {
    await f.nodes.register({ action: 'add', name: n }); await hello(n, n === 'unsafe' ? { platform: 'win32', sandboxed: 'account' } : {});
  }
  const weight = async (name, w) => assert.equal((await call('/flow/nodes', sign({ action: 'node-weight', name, weight: w })))[0], 200);
  const pick = () => f.nodes.pickTagged('demo', 'demo', 'cursor');
  const jobs = f._t.jobs();
  for (const [candidate, other] of [['away','alpha'], ['alpha','away']]) {
    await weight(other, 'manual');
    for (const [w, idle, full] of [
      ['prefer', candidate, 'backup'], ['normal', candidate === 'away' ? 'backup' : candidate, 'backup'],
      ['less', 'backup', 'backup'], ['manual', 'backup', 'backup']
    ]) {
      await weight(candidate, w);
      assert.equal(pick(), idle);
      jobs.push({ node: candidate, status: 'running' }); assert.equal(pick(), full);
      jobs.pop();
      jobs.push({ node: 'backup', status: 'running' }); assert.equal(pick(), w === 'manual' ? 'backup' : candidate);
      jobs.pop();
    }
  }
  await weight('alpha', 'normal'); await weight('away', 'manual');
  jobs.push({ node: 'alpha', status: 'queued' }); assert.equal(pick(), 'backup'); jobs.pop();
  await weight('alpha', 'manual'); await weight('backup', 'manual');
  assert.throws(pick, /匹配的节点都设了仅手动/);
  const [code, j] = await job('away'); assert.equal(code, 200, j.error); assert.equal(j.node, 'away');
});

test('常离线等待十分钟保持正常，24 小时告警；上下线写标记、摘要按节点合并', async t => {
  const { f, conf, call, hello, job, advance } = fixture(t);
  await f.nodes.register({ action: 'add', name: 'away' }); await hello('away');
  advance(11 * 60000);
  const [code, j] = await job('away'); assert.equal(code, 200, j.error); assert.equal(j.status, 'queued');
  const detail = (await call('/flow/job', null, 'console', { id: j.id }))[1];
  assert.match(detail.log, /等 away 上线（常离线机器，上线后自动开跑）/);
  const apply = { id: 'second', node: 'away', status: 'applying', applyStartedAt: Date.now(), createdAt: Date.now(), log: '' };
  f._t.jobs().push(apply);
  advance(600001); await f.nodes.tick();
  assert.equal(f._t.beatCheck().some(p => p.id === 'nodes'), false);
  assert.equal(apply.waitNode, true); assert.match(apply.log, /常离线机器/);
  const marker = path.join(conf, 'nodes', 'away.offline');
  assert.equal(fs.existsSync(marker), true);
  const needs = (await call('/flow/summary'))[1].needs.filter(n => n.kind === 'node-away');
  assert.deepEqual(needs.map(n => [n.node, n.count]), [['away', 2]]);
  advance(24 * H - 600001); await f.nodes.tick();
  assert.match(f._t.beatCheck().find(p => p.id === 'nodes').why, /等开跑.*等合入/);
  await hello('away'); assert.equal(fs.existsSync(marker), false);
  const events = path.join(conf, 'events.jsonl');
  assert.doesNotMatch(fs.existsSync(events) ? fs.readFileSync(events, 'utf8') : '', /执行节点 away 已/);
});

for (const loop of [false, true]) test((loop ? '回环' : 'VPS') + '认可经任务接口、主控草稿和窗口批准，打回、草稿和交接各用自己的日期', async t => {
  const { f, dir, call, sign, hello, job, advance } = fixture(t, loop);
  const repo = 'node:local-pc/demo';
  const j = { id: 'worked', cwd: repo, node: 'local-pc', project: 'demo', mode: 'read', title: '保留检查结果', executor: 'cursor', createdAt: Date.now(), log: '' };
  f._t.jobs().push(j);
  const praise = (note, id = j.id) => call('/flow/jobs', { action: 'praise', id, note });
  j.status = 'running'; assert.equal((await praise('明天'))[0], 400);
  j.status = 'done'; assert.equal((await praise('字'.repeat(301)))[0], 400);
  assert.equal((await praise('明天继续'))[1].already, false);
  assert.equal((await praise('另一意见'))[1].already, true);
  const single = (await call('/flow/rules', null, 'mcp', { action: 'candidates' }))[1].candidates;
  assert.deepEqual(single[0].events.map(e => e.type), ['praise']);
  f._t.jobs().push({ ...j, id: 'applied', praised: false, status: 'applied' });
  assert.equal((await praise(undefined, 'applied'))[0], 200);
  const rejected = { ...j, id: 'bad', status: 'awaiting', praised: false };
  f._t.jobs().push(rejected);
  const [status, failed] = await call('/flow/action', { action: 'reject', id: rejected.id, note: '下周复查' });
  assert.equal(status, 200, failed.error);
  const db = () => readJson(path.join(dir, 'rules.json'));
  assert.equal(db().events.find(e => e.kind === 'reject').reason, '下周（2026-12-14～12-20）复查');
  const [e] = db().events;
  assert.equal(e.note, '明天（2026-12-08）继续');
  assert.deepEqual([e.repo,e.job,e.title,e.type], ['local-pc:demo',j.id,j.title,'praise']);
  advance(24 * H);
  const candidates = (await call('/flow/rules', null, 'mcp', { action: 'candidates' }))[1].candidates;
  assert.equal(candidates[0].events.length, 2);
  const schema = require('../flow-mcp.js').TOOLS.find(x => x.name === 'rules').inputSchema.properties;
  assert.ok(schema.form.enum.includes('practice')); assert.equal(schema.events.minItems, 1);
  const fields = { action: 'draft', repo: e.repo, title: '今天确认', text: '明天复用', why: '昨天生效', keywords: ['复用'], events: [e.id] };
  const draft = form => call('/flow/rule-drafts', { ...fields, form }, 'mcp');
  assert.equal((await draft('lesson'))[0], 400);
  const [ok, d] = await draft('practice'); assert.equal(ok, 200, d.error);
  assert.deepEqual([db().drafts[0].title,d.text,d.why], ['今天（2026-12-08）确认','明天（2026-12-09）复用','昨天（2026-12-07）生效']);
  assert.equal((await call('/flow/rules', { action: 'approve', id: d.id }, 'mcp'))[0], 403);
  assert.equal((await call('/flow/rules', sign({ action: 'rule-approve', id: d.id })))[0], 200);
  const practice = readJson(path.join(dir, 'lessons.json'))[repo][0];
  assert.equal(practice.kind, 'practice'); assert.equal(practice.pinned, true);
  if (!loop) {
    await f.nodes.register({ action: 'add', name: 'local-pc' }); await hello('local-pc');
    const [code, created] = await job('local-pc', { mode: 'write', pre_review: false });
    assert.equal(code, 200, created.error);
    const poll = await f.nodes.handle('local-pc', '/node/poll', { v: 1, running: [] });
    const spec = poll.jobs.find(spec => spec.id === created.id);
    assert.match(spec.prompt, /这个仓库之前被认可的做法/);
    assert.ok(spec.prompt.includes(d.text));
  }
  advance(24 * H);
  assert.equal((await call('/flow/handoff', { text: '今天交接' }))[0], 200);
  assert.equal(readJson(path.join(dir, 'handoff.json'))[0].text, '今天（2026-12-09）交接');
  assert.equal(db().events[0].note, '明天（2026-12-08）继续');
});

test('历史踩坑与好做法独立取置顶项，五条 / 1500 字与三条 / 600 字互不占用', t => {
  const { dir } = fixture(t);
  const repo = '/project';
  const row = (i, practice, length) => ({ id: String(i), t: Date.now(), pinned: true, ...(practice && { kind: 'practice' }), text: String(i) + '字'.repeat(length) });
  const rows = [...Array.from({ length: 6 }, (_, i) => row(i, false, 290)), ...Array.from({ length: 4 }, (_, i) => row(i + 6, true, 190))];
  const file = path.join(dir, 'lessons.json'); writeJson(file, { [repo]: rows });
  const lessons = require('../flow-lessons.js')({ DIR: dir });
  const used = [];
  const sections = lessons.attach(repo, undefined, x => used.push(x.id)).split('## ').slice(1);
  assert.equal(sections.length, 2);
  for (const [i, [title, count, limit]] of [[/定下的规矩/,5,1500],[/被认可/,3,600]].entries()) {
    assert.match(sections[i], title);
    const body = sections[i].split('\n').slice(1).filter(x => x.startsWith('- '));
    assert.equal(body.length, count); assert.ok(body.join('\n').length + 1 <= limit);
  }
  assert.deepEqual(used, ['5','4','3','2','1','9','8','7']);
  assert.deepEqual(readJson(file)[repo], rows);
});

test('主控和窗口能手记教训，其他来源不行；相似的并进旧条目', async t => {
  const { call, dir, sign } = fixture(t);
  const add = (text, source) => call('/flow/lessons', source ? { action: 'add', repo: '/proj', text }
    : sign({ action: 'lesson-add', id: '/proj', values: { text } }), source);
  const [c1, r1] = await add('改配置前先备份 config.json 文件', 'mcp'); assert.equal(c1, 200, r1.error); assert.equal(r1.merged, false);
  const [c2, r2] = await add('改配置前先备份 config.json'); assert.equal(c2, 200, r2.error);
  assert.deepEqual([r2.merged, r2.id, r2.n], [true, r1.id, 2]);
  assert.equal((await add('执行者想塞进去的一条教训', 'feishu'))[0], 403);
  assert.equal((await add('短', 'mcp'))[0], 400);
  // 主控经工作流桥也能看、删（以前两个都被桥挡成 403）
  const [cl, listed] = await call('/flow/lessons', null, 'mcp', { repo: '/proj' }); assert.equal(cl, 200); assert.equal(listed.list.length, 1);
  const rows = readJson(path.join(dir, 'lessons.json'))['/proj'];
  assert.deepEqual(rows.map(x => [x.kind, x.src, x.external]), [['lead', 'lead', false]]);
});

test('超长做法括注后仍能注入，正文与旧段分别封顶', t => {
  const { dir } = fixture(t), repo = '/length', file = path.join(dir, 'lessons.json');
  const row = (id, text, kind) => ({ id, t: Date.now(), text, kind, pinned: true });
  writeJson(file, { [repo]: [row('old', '甲'.repeat(750)), row('new', '乙'.repeat(750)), row('p', '好'.repeat(630), 'practice')] });
  const attached = require('../flow-lessons.js')({ DIR: dir }).attach(repo);
  assert.ok(attached.includes('乙'.repeat(750))); assert.ok(!attached.includes('甲'));
  assert.equal(attached.split('被认可的做法')[1].split('\n').slice(1).join('\n').length, 600);
});

test('窗口代理签实际档位并带窗口头，脚本自带同名头仍被拒', async t => {
  const { f, call, sign } = fixture(t);
  await f.nodes.register({ action: 'add', name: 'worker' });
  const file = require.resolve('../../local/server.js'), src = fs.readFileSync(file, 'utf8');
  const code = src.slice(src.indexOf('async function proxyAgent('), src.indexOf('let lastSeen =', src.indexOf('async function proxyAgent(')));
  let forwarded;
  const proxy = require('node:vm').runInNewContext(code + '\nproxyAgent', {
    tun: { remote: {} }, auth: { cli: r => r.cli, authorized: r => r.authorized }, Buffer,
    actionPath: require('../window-proof.js').actionPath, signer: { sign: b => sign(b).windowProof },
    bulk: { up: false }, cfg: { local: { agent: 3920 } }, keepAlive: false,
    json: (res, status) => status,
    http: { request(opts) { return { on() {}, end(data) { forwarded = { opts, body: JSON.parse(data) }; } }; } }
  });
  const req = { method: 'POST', headers: { 'x-vpsc-window': '1' } };
  const fields = { action: 'node-weight', name: 'worker', weight: 'manual' };
  for (const extra of [{ cli: true, authorized: true }, { authorized: false }]) {
    assert.equal(await proxy({ ...req, ...extra }, {}, '/flow/nodes', null, { ...fields }), 403);
    assert.equal(forwarded, undefined);
  }
  await proxy({ ...req, headers: {}, authorized: true }, {}, '/flow/nodes', null, { ...fields });
  assert.equal(forwarded.opts.headers['x-vpsc-window'], '1');
  assert.equal(forwarded.opts.path, '/flow/nodes');
  assert.equal((await call(forwarded.opts.path, forwarded.body))[0], 200);
  assert.equal(f.nodes.describe('worker').weight, 'manual');
});
