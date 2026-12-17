'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const rules = require('../flow-rules.js');
const DAY = 864e5;

function fixture(t) {
  const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-rules-'));
  t.after(() => fs.rmSync(DIR, { recursive: true, force: true }));
  let time = Date.now(), seq = 0;
  const cfg = {}, lessons = require('../flow-lessons.js')({ DIR });
  const open = () => rules({ DIR, now: () => time, lessons, getCfg: () => cfg });
  const mod = open(), repo = '/work/project';
  const note = (reason, fields = {}, kind = 'verify', source) => mod.note({ id: 'j' + ++seq, cwd: repo, ...fields }, reason, '验收未通过', source, kind);
  const draft = (changes = {}) => mod.draft({ repo, title: '检查边界', text: '补上空值测试', why: '两次漏测', form: 'lesson',
    keywords: ['null'], events: [note('NULL 漏测').id, note('没有检查 null').id], ...changes });
  return { DIR, repo, cfg, mod, open, note, draft, lessons, advance: n => { time += n; } };
}
test('打回理由共用账本脱敏，按仓库去重，重启后仍保留来源和单号', t => {
  const f = fixture(t), remote = { node: 'worker', project: 'demo', id: 'r', autoReworkOf: 'parent' };
  const raw = '/home/alice/a token=secret sk-test-secret\n第二行';
  f.note(raw, { node: 'vps', mode: 'read', id: 'a' }, 'reject');
  f.note(raw, { node: 'vps', mode: 'read', id: 'a' }, 'reject');
  f.note('', {}, 'rework', '外部');
  f.note(raw, remote, 'verify'); f.note(raw, remote, 'verify');
  f.note('审查意见', { ...remote, taint: { why: '外部' } }, 'review');
  f.cfg.autoOpt = { rules: false }; f.note('关了不记');
  const file = path.join(f.DIR, 'rules.json'), { events } = JSON.parse(fs.readFileSync(file));
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(events.map(e => [e.repo, e.kind, e.external]), [[f.repo,'reject',false],[f.repo,'rework',true],['worker:demo','verify',false],['worker:demo','review',true]]);
  assert.doesNotMatch(events[0].reason, /alice|secret|sk-|第二行/);
  assert.equal(events[0].reason, require('../flow-ledger.js').summary(raw));
  assert.equal(events[1].reason, '验收未通过');
  assert.ok(events.every(e => e.id && e.t && e.cls && e.job));
  assert.deepEqual(f.open().candidates().flatMap(g => g.events.map(e => e.sourceName)), ['你拒绝','你返工','验收没过','审查没过']);
});
test('候选按仓库、时间和是否引用筛选，只接受同仓库的不同事件', t => {
  const f = fixture(t);
  f.note('过期'); f.advance(31 * DAY);
  const a = f.note('第一条'), b = f.note('另一个说法', { taint: {} });
  const c = f.note('别的仓库', { cwd: '/other' });
  assert.deepEqual(f.mod.candidates({ repo: f.repo })[0].events.map(e => e.id), [a.id,b.id]);
  assert.deepEqual(f.mod.candidates({ since: b.t + 1 }), []);
  assert.equal(f.mod.candidates().length, 1);
  const fields = { repo: f.repo, title: '踩坑', text: '备份', why: '漏了', form: 'lesson', keywords: ['备份'], events: [a.id,b.id] };
  for (const [invalid, why] of [
    [{ events: [a.id] }, /两|2/], [{ events: [a.id,a.id] }, /重复|不同/],
    [{ events: [a.id,c.id] }, new RegExp(c.id)], [{ events: [a.id,'missing'] }, /missing/],
    [{ keywords: [] }, /关键词/], [{ keywords: ['a'] }, /关键词/], [{ keywords: Array(9).fill('关键') }, /关键词/],
    [{ title: '字'.repeat(61) }, /标题/], [{ text: '字'.repeat(601) }, /规矩|正文/], [{ why: '字'.repeat(301) }, /归纳|理由/], [{ form: 'other' }, /形式|类型/],
  ]) assert.throws(() => f.mod.draft({ ...fields, ...invalid }), why);
  const d = f.mod.draft(fields);
  assert.equal(d.external, true); assert.deepEqual(f.mod.candidates(), []);
  assert.throws(() => f.mod.draft(fields), new RegExp(a.id));
  f.mod.decline(d.id, '再观察');
  assert.deepEqual(f.open().candidates(), []);
  assert.equal(f.mod.list().drafts[0].note, '再观察');
  assert.throws(() => f.mod.withdraw(d.id));
  f.advance(91 * DAY); f.note('触发清理');
  const evidence = f.open().list().drafts[0].evidence;
  assert.deepEqual(evidence.map(e => [e.job,e.t,e.reason,e.sourceName]), [a,b].map(e => [e.job,e.t,e.reason,'验收没过']));
});
test('每仓最多 500 条，只留 90 天，清理一个仓库不挤掉另一个仓库', t => {
  const f = fixture(t);
  f.note('该过期', { cwd: '/old' }); f.advance(91 * DAY); f.note('别的仓库', { cwd: '/other' });
  for (let i = 0; i < 501; i++) f.note(String(i));
  const { events } = JSON.parse(fs.readFileSync(path.join(f.DIR, 'rules.json')));
  assert.equal(events.length, 501); assert.equal(events[0].repo, '/other'); assert.equal(events[1].reason, '1');
});
test('规则生效后，关键词对得上的零散踩坑由规则接管：不再附、不算照犯', async t => {
  const f = fixture(t);
  f.lessons.add(f.repo, { items: ['传 null 进来会崩，要先判空'] });
  f.lessons.add(f.repo, { kind: 'verify', items: ['验收「npm test」曾挂在：not ok 1 - 日期跨月'] });
  const [nullRow] = f.lessons.list(f.repo);
  f.lessons.add(f.repo, { items: ['传 null 进来会崩，要先判空'], attached: [nullRow.id] });
  assert.equal(f.lessons.stubborn(f.repo).length, 1);
  const d = f.draft();
  await f.mod.approve(d.id);
  const rows = f.lessons.list(f.repo);
  assert.equal(rows.find(x => x.id === nullRow.id).covered, d.id);
  assert.ok(!rows.find(x => x.kind === 'verify').covered);
  assert.equal(f.lessons.stubborn(f.repo).length, 0);
  const text = f.lessons.attach(f.repo);
  assert.match(text, /定下的规矩[\s\S]*补上空值测试/); assert.doesNotMatch(text, /先判空/); assert.match(text, /日期跨月/);
});
test('同意踩坑后按关键词记复发，对照窗口与生效时长相同，停用时冻结', async t => {
  const f = fixture(t);
  f.note('NuLl 很早'); f.advance(4 * DAY);
  const d = f.draft(); f.advance(DAY);
  const r = await f.mod.approve(d.id);
  assert.equal(r.status, 'active'); assert.equal(f.lessons.list(f.repo)[0].pinned, true);
  f.note('Null 同时'); f.advance(2 * DAY);
  f.note('NULL 外仓', { cwd: '/other' }); f.note('无关'); f.note('nULl 命中');
  const current = () => f.mod.list().rules[0];
  assert.deepEqual(current().stats, { days: 2, after: 1, before: 2 });
  assert.equal(current().recurrences[0].job, 'j7');
  f.mod.retire(d.id); f.advance(100 * DAY); f.note('NuLl 停用后');
  assert.equal(f.lessons.list(f.repo).length, 0);
  assert.deepEqual(f.open().list().rules[0].stats, { days: 2, after: 1, before: 2 });
});
test('撤回限起草人，待处理提醒消失，已引用过的事件不可再用', t => {
  const f = fixture(t), events = [f.note('漏判空值').id, f.note('空值会崩').id];
  const b = { repo: f.repo, events, title: '判断空值', text: '检查输入', why: '同一类错', form: 'lesson', keywords: ['空值'] };
  const d = f.mod.draft(b, '主控甲');
  assert.throws(() => f.mod.withdraw(d.id, '主控乙'), /自己/);
  f.mod.withdraw(d.id, '主控甲');
  assert.deepEqual(f.mod.needs(), []); assert.deepEqual(f.mod.candidates(), []);
  assert.throws(() => f.mod.draft(b), /已被引用/);
});

test('同意常驻踩坑时落盘中断，重启补齐一条，生效时刻仍是同意的时刻', async t => {
  const f = fixture(t), d = f.draft(), file = path.join(f.DIR, 'lessons.json');
  fs.mkdirSync(file);
  await assert.rejects(f.mod.approve(d.id), /没写进去/);
  fs.rmdirSync(file); f.advance(DAY);
  const reopened = f.open(), r = reopened.list().rules[0];
  assert.equal(r.status, 'active'); assert.equal(r.effectiveAt, d.t); assert.equal(f.lessons.list(f.repo).length, 1);
  assert.equal(reopened.list().rules[0].stats.days, 1);
});

test('本机落地写单还原含冒号的目录，失败和取消都可重派', async t => {
  const f = fixture(t), jobs = [], calls = [], repo = '/work/带:冒号';
  const mod = rules({ DIR: f.DIR, jobs: () => jobs, lessons: f.lessons, getCfg: () => ({}), create: async (b, opts) => {
    calls.push([b,opts]); jobs.push({ id: opts.ruleJob, status: 'queued' });
  } });
  const events = ['一','二'].map(id => mod.note({ id, cwd: repo }, '漏测', '', true, 'rework').id);
  const d = mod.draft({ repo, events, title: '检查', text: '漏了断言', why: '两单都漏了', form: 'test', keywords: ['漏测'] });
  for (const status of ['cancelled','failed']) {
    await mod.approve(d.id, 'cursor'); Object.assign(jobs.at(-1), { status });
    assert.equal(mod.list().rules[0].status, 'failed'); assert.ok(mod.list().rules[0].error);
    assert.equal(mod.list().rules[0].executor, 'cursor'); // 「再派一次」默认还用上次选的
    const [b, opts] = calls.at(-1);
    assert.deepEqual([b.cwd,b.node,b.needs_approval,b.executor,opts.entry], [repo,undefined,true,'cursor','desktop']);
    assert.ok(b.taint);
  }
});

test('仓库静置超过九十天后也清理事件，长期开着的规则仍能看见生效前对照', async t => {
  const f = fixture(t);
  f.note('null 太早'); f.advance(91 * DAY);
  const d = f.draft(); f.advance(DAY); await f.mod.approve(d.id);
  f.advance(120 * DAY);
  assert.deepEqual(f.open().list().rules[0].stats, { days: 120, after: 0, before: 2 });
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.DIR, 'rules.json'))).events.length, 0);
});
