'use strict';
// 十包 ⑩：变更日志 + 月度现状说明（验收标准 docs/acceptance/ten-packages.md「⑩」）
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const CL = require('../flow-changelog.js');
const { judge } = require('../flow-beat.js');

const T = Date.UTC(2026, 10, 28, 6, 5); // 北京 11-28 14:05
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-cl-'));
const job = (o = {}) => ({ id: 'j1', title: '改按钮', cwd: '/home/dev/app', executor: 'codex', model: 'gpt-x', files: [{ path: 'a' }, { path: 'b' }], ...o });
const rec = (o = {}) => ({ t: T, kind: 'job', id: 'j1', who: 'auto', act: '自动合并', title: '改按钮', cwd: '/home/dev/app', detail: '没有风险项，2 个文件', ...o });

test('哪些 audit 算改了目录：合并 / 撤销 / 提交；批准了没合进去、拒绝、派单都不算', () => {
  assert.equal(CL.kindOf(rec()), 'merge');
  assert.equal(CL.kindOf(rec({ act: '流程自动合并', who: 'pipe' })), 'merge');
  assert.equal(CL.kindOf(rec({ act: '批准并合并', who: 'you', detail: 'abc · 已合并' })), 'merge');
  assert.equal(CL.kindOf(rec({ act: '批准并合并', who: 'you', detail: 'abc · 没合进去：conflict' })), '');
  assert.equal(CL.kindOf(rec({ act: '撤销已合并的改动' })), 'revert');
  assert.equal(CL.kindOf(rec({ act: '提交到 git', detail: '提交 abc1234' })), 'commit');
  assert.equal(CL.kindOf(rec({ act: '提交到 git', detail: '' })), '');
  for (const act of ['拒绝改动', '派单', '取消任务', '自动重试']) assert.equal(CL.kindOf(rec({ act })), '', act);
  assert.equal(CL.kindOf(rec({ kind: 'sched' })), '');
});

test('一行大白话：时间（北京）、标题、执行者、文件数、谁批准的、单号', () => {
  const l = CL.entryLine(rec(), job());
  assert.equal(l, '- 2026-11-28 14:05 合并「改按钮」 · Codex gpt-x · 2 个文件 · 自动合并（没有风险项）（j1）\n');
  assert.match(CL.entryLine(rec({ act: '批准并合并', who: 'you', detail: 'x · 已合并' }), job()), /你批准/);
  assert.match(CL.entryLine(rec(), job({ batchOf: ['a', 'b', 'c'] })), /合批 3 单/);
  assert.match(CL.entryLine(rec(), null), /从操作记录重建/);
  assert.equal(CL.entryLine(rec({ act: '提交到 git', detail: '提交 abc1234' }), job()), '  - 2026-11-28 14:05 提交 abc1234（j1）\n');
  assert.match(CL.entryLine(rec({ act: '撤销已合并的改动', who: 'you', detail: '整单撤销' }), job()), /撤销「改按钮」 · 你 · 整单撤销/);
});

test('同名目录不串文件', () => {
  assert.notEqual(CL.fileName('/home/dev/a/app'), CL.fileName('/home/dev/b/app'));
  assert.match(CL.fileName('/home/dev/a/app'), /^app-[0-9a-f]{6}\.md$/);
});

test('追加：同一项目两单接连合并都在，只有一个表头；不写进项目目录', () => {
  const d = tmp(), proj = path.join(d, 'proj');
  fs.mkdirSync(proj);
  const c = CL({ DIR: path.join(d, 'flow'), HOME: d });
  const j1 = job({ cwd: proj }), j2 = job({ id: 'j2', title: '改标题', cwd: proj });
  assert.equal(c.onAudit(rec({ cwd: proj }), j1, [j1, j2]), true);
  assert.equal(c.onAudit(rec({ id: 'j2', title: '改标题', cwd: proj }), j2, [j1, j2]), true);
  assert.equal(c.onAudit(rec({ act: '拒绝改动', cwd: proj }), j1, [j1, j2]), false);
  const t = fs.readFileSync(c.fileOf(proj), 'utf8');
  assert.equal(t.match(/变更日志/g).length, 1);
  assert.match(t, /合并「改按钮」[\s\S]*合并「改标题」/);
  assert.deepEqual(fs.readdirSync(proj), [], '项目目录里什么都没写');
  fs.rmSync(d, { recursive: true, force: true });
});

test('文件被删了：下一次写之前、或定时检查时，从 audit.jsonl 重建', () => {
  const d = tmp(), DIR = path.join(d, 'flow');
  fs.mkdirSync(DIR, { recursive: true });
  const c = CL({ DIR, HOME: d });
  const old = [
    rec({ id: 'o1', title: '旧一', t: T - 3 * 864e5 }),
    rec({ id: 'o2', title: '旧二', act: '批准并合并', who: 'you', detail: 'x · 已合并', t: T - 2 * 864e5 }),
    rec({ id: 'o3', title: '不算', act: '拒绝改动' }),
    { ...rec({ id: 'o4', title: '旧记录没 cwd' }), cwd: undefined },
  ];
  fs.writeFileSync(path.join(DIR, 'audit.jsonl'), old.map((r) => JSON.stringify(r)).join('\n') + '\n{坏行\n');
  // 定时检查：没文件就重建（11-28 之前的记录没 cwd，靠 jobs 补）
  assert.deepEqual(c.ensure([{ id: 'o4', cwd: '/home/dev/app', title: '旧记录没 cwd' }]), ['/home/dev/app']);
  let t = fs.readFileSync(c.fileOf('/home/dev/app'), 'utf8');
  assert.match(t, /旧一[\s\S]*旧二[\s\S]*旧记录没 cwd/);
  assert.doesNotMatch(t, /不算/);
  assert.deepEqual(c.ensure([]), [], '文件在就不动');
  // 删了再来一单：先重建再追加，这一单不重复
  fs.rmSync(c.fileOf('/home/dev/app'));
  c.onAudit(rec({ id: 'n1', title: '新的' }), job({ id: 'n1', title: '新的' }), []);
  t = fs.readFileSync(c.fileOf('/home/dev/app'), 'utf8');
  assert.match(t, /旧一[\s\S]*旧二[\s\S]*新的/);
  assert.equal(t.match(/新的/g).length, 1);
  fs.rmSync(d, { recursive: true, force: true });
});

test('月度说明：1 号起生成上个月的；上线前的月份不补；服务没开过 1 号，起来后补；生成过不重复', () => {
  const d = tmp(), DIR = path.join(d, 'flow');
  fs.mkdirSync(DIR, { recursive: true });
  const c = CL({ DIR, HOME: d, ledgerFiles: [path.join(d, 'none.md')] });
  const nov28 = T, dec1 = Date.UTC(2026, 10, 30, 16, 30), dec5 = Date.UTC(2026, 11, 5, 2);
  assert.equal(c.missing(nov28), '', '上线当月：10 月的不补');
  let calls = 0;
  const ctx = () => { calls++; return { jobs: [], scheds: [{ on: true, title: '晨报', whenText: '每天 09:00' }, { on: false, title: '停了的' }], executors: [{ name: 'Codex', installed: true, loggedIn: true }, { name: 'Grok', installed: false }], auth: [], beats: [] }; };
  assert.equal(c.monthly(ctx, nov28), '');
  assert.equal(calls, 0);
  fs.writeFileSync(path.join(DIR, 'audit.jsonl'), [rec(), rec({ id: 'j2', act: '批准并合并', who: 'you', detail: 'x · 已合并' }), rec({ id: 'j3', act: '撤销已合并的改动' }), rec({ id: 'j9', t: dec5 })].map((r) => JSON.stringify(r)).join('\n') + '\n');
  // 12 月 1 号那天没开，5 号才起来：补 11 月的
  assert.equal(c.missing(dec5), '2026-11');
  const f = c.monthly(ctx, dec5);
  assert.equal(path.basename(f), '现状-2026-11.md');
  const t = fs.readFileSync(f, 'utf8');
  assert.match(t, /\| ~\/app \| 2 \| 1 \| 1 \|/, '11 月合并 2（自动 1）、撤销 1；12 月那单不算');
  assert.match(t, /「晨报」 · 每天 09:00/); assert.doesNotMatch(t, /停了的/);
  assert.match(t, /Codex：能用/); assert.match(t, /Grok：没装/);
  assert.match(t, /没找到台账副本/);
  assert.match(t, /不调模型/);
  assert.equal(c.missing(dec5), '');
  assert.equal(c.monthly(ctx, dec5), '', '生成过不重复');
  assert.equal(c.missing(dec1), '', '同一个月里再问也是已有');
  fs.rmSync(d, { recursive: true, force: true });
});

test('台账副本：数「- #N」行和高档', () => {
  const d = tmp(), f = path.join(d, 'open.md');
  fs.writeFileSync(f, '# 台账\n\n- #2 【高】a\n- #9 【中】b\n- #45 【高】c\n说明\n');
  const r = CL.readLedger([path.join(d, 'none.md'), f]);
  assert.equal(r.n, 3); assert.equal(r.high, 2); assert.equal(r.file, f);
  assert.equal(CL.readLedger([path.join(d, 'none.md')]), null);
  fs.rmSync(d, { recursive: true, force: true });
});

test('心跳：上个月的说明过了 3 号还没生成要报，1–2 号不报', () => {
  const on = (t) => judge({}, { now: t, startedAt: t - 3600e3, monthly: '2026-11' }).filter((p) => p.id === 'monthly');
  assert.equal(on(Date.UTC(2026, 11, 1, 2)).length, 0);
  assert.equal(on(Date.UTC(2026, 11, 2, 2)).length, 0);
  assert.match(on(Date.UTC(2026, 11, 3, 2))[0].why, /2026-11/);
  assert.equal(judge({}, { now: Date.UTC(2026, 11, 9), startedAt: 0, monthly: '' }).filter((p) => p.id === 'monthly').length, 0);
});

test('上个月：跨年', () => {
  assert.equal(CL.prevMonth('2027-01'), '2026-12');
  assert.equal(CL.prevMonth('2026-11'), '2026-10');
});
