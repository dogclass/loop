'use strict';
// 2e ① B1：需要你处理里的外部步骤 / 告知卡、忽略后 24 小时内重开（验收标准 docs/acceptance/loop-2e-edit-needs.md）
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const S = require('../flow-steps.js');

const H = 3600e3;
function rig(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-steps-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const clock = { t: Date.UTC(2026, 11, 10, 2) };
  return { dir, clock, api: S({ DIR: dir, now: () => clock.t }) };
}

test('建卡校验：只有 step / notice；标题必填 ≤60；说明 ≤300；外链只认 https、不许带用户名密码', (t) => {
  const { api } = rig(t);
  assert.throws(() => api.add({ kind: 'todo', title: 'x' }), /两种/);
  assert.throws(() => api.add({ kind: 'step', title: '  ' }), /标题要填/);
  assert.throws(() => api.add({ kind: 'step', title: '字'.repeat(61) }), /最多 60/);
  assert.throws(() => api.add({ kind: 'step', title: 'x', text: '字'.repeat(301) }), /最多 300/);
  for (const url of ['http://open.bigmodel.cn', 'javascript:alert(1)', 'file:///etc/passwd', 'https://open.bigmodel.cn@evil.example', 'https://u:p@x.example', '不是网址'])
    assert.throws(() => api.add({ kind: 'step', title: '充值', url }), (e) => e.status === 400, url);
  assert.throws(() => api.add({ kind: 'step', title: 'x', url: 'https://a.example/' + 'a'.repeat(500) }), /最多 500/);
  const row = api.add({ kind: 'step', title: '去智谱控制台充值', text: '余额只剩 3 元', url: 'https://open.bigmodel.cn/usercenter' }, '主控');
  assert.equal(row.kind, 'step'); assert.equal(row.by, '主控');
  assert.equal(row.url, 'https://open.bigmodel.cn/usercenter');
  const n = api.add({ kind: 'notice', title: '知会一声' });
  assert.equal(n.url, undefined);
});

test('标题和说明按样式打码；落盘文件 0600、重启读得回来', (t) => {
  const { api, dir, clock } = rig(t);
  const token = 'sk-' + 'a'.repeat(40);
  const row = api.add({ kind: 'step', title: '换令牌 ' + token, text: 'Authorization: Bearer ' + 'b'.repeat(40) });
  assert.doesNotMatch(JSON.stringify(row), /aaaaaaaaaa|bbbbbbbbbb/);
  const file = path.join(dir, 'steps.json');
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /aaaaaaaaaa|bbbbbbbbbb/);
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const again = S({ DIR: dir, now: () => clock.t });
  assert.deepEqual(again.needs().map((x) => x.id), [row.id]);
});

test('开着的最多 20 张；同 key 开着的只更新不新开', (t) => {
  const { api } = rig(t);
  const a = api.add({ kind: 'notice', title: '满了', text: '挤掉 1 条', key: 'lessons-full:/p' });
  const b = api.add({ kind: 'notice', title: '满了', text: '挤掉 3 条', key: 'lessons-full:/p' });
  assert.equal(b.id, a.id); assert.equal(b.updated, true);
  assert.equal(api.needs().length, 1); assert.equal(api.needs()[0].why, '挤掉 3 条');
  for (let i = 1; i < S.OPEN_MAX; i++) api.add({ kind: 'step', title: '第 ' + i + ' 步' });
  assert.throws(() => api.add({ kind: 'step', title: '再来一张' }), (e) => e.status === 409 && /先处理几张/.test(e.message));
  // 满了的时候同 key 更新照样行（不算新开）
  assert.equal(api.add({ kind: 'notice', title: '满了', text: '挤掉 4 条', key: 'lessons-full:/p' }).id, a.id);
  // 关掉一张就能再开
  api.act(api.needs()[0].id, 'done');
  api.add({ kind: 'step', title: '再来一张' });
});

test('做完 / 忽略后不在待办里、进最近；24 小时内能重开，过了不能、也从文件里清掉', (t) => {
  const { api, clock } = rig(t);
  const s1 = api.add({ kind: 'step', title: '去后台核对一项' });
  const s2 = api.add({ kind: 'notice', title: '知会一声' });
  api.act(s1.id, 'done'); clock.t += 1000;
  api.act(s2.id, 'ack');
  assert.deepEqual(api.needs(), []);
  assert.deepEqual(api.recent().map((x) => [x.id, x.closed]), [[s1.id, 'done'], [s2.id, 'ack']]);
  assert.equal(api.act(s1.id, 'done').closed, 'done', '重复点不报错');
  clock.t += 23 * H;
  api.act(s1.id, 'reopen');
  assert.deepEqual(api.needs().map((x) => x.id), [s1.id]);
  assert.equal(api.needs()[0].at, clock.t, '重开算新的一条，排到最新');
  clock.t += 2 * H; // s2 关掉已超过 24 小时
  assert.throws(() => api.act(s2.id, 'reopen'), (e) => e.status === 404);
  assert.deepEqual(api.list().map((x) => x.id), [s1.id], '超过 24 小时的从文件里清掉');
  assert.throws(() => api.act(s1.id, 'delete'), /只能/);
  assert.throws(() => api.act('nope', 'done'), (e) => e.status === 404);
});

test('接口：主控和窗口能建卡，只有窗口能做完 / 忽略 / 重开；需要你处理带出卡片和最近忽略；失败单 / 巡检点知道了 24 小时内能重开', async (t) => {
  const flow = require('../flow');
  const P = require('../flow-patrol.js');
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-steps-api-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = path.join(dir, 'flow');
  fs.mkdirSync(store);
  const cwd = dir + '/proj';
  fs.writeFileSync(path.join(store, 'patrol.json'), JSON.stringify({ day: P.bjDay(Date.now()), startedAt: Date.now(), done: true,
    items: { [cwd]: { cwd, st: 'fail', code: 1, why: 'boom', at: Date.now() } } }));
  fs.writeFileSync(path.join(store, 'jobs.json'), JSON.stringify([{ id: 'f1', title: '挂了的单', status: 'failed', error: 'x', cwd, files: [], endedAt: Date.now() }]));
  const api = flow({ HOME: dir, CONF_DIR: dir }, { noTimers: true });
  const steps = (body, source) => api.handle('/flow/steps', body ? 'POST' : 'GET', new URLSearchParams(), () => body, source);
  const sum = async () => (await api.handle('/flow/summary', 'GET', new URLSearchParams(), () => ({}), 'console'))[1];

  assert.equal((await steps({ action: 'add', kind: 'step', title: '执行者不能建' }, 'client'))[0], 403);
  const [c1, card] = await steps({ action: 'add', kind: 'step', title: '去智谱控制台充值', url: 'https://open.bigmodel.cn/' }, 'mcp');
  assert.equal(c1, 200); assert.equal(card.by, '主控');
  const [, note] = await steps({ action: 'add', kind: 'notice', title: '知会一声' }, 'console');
  assert.equal((await steps({ action: 'ack', id: card.id }, 'mcp'))[0], 403, '主控不能替你点');
  assert.equal((await steps(null, 'mcp'))[0], 200, '主控能看');

  let s = await sum();
  const kinds = s.needs.map((n) => n.kind);
  for (const k of ['step', 'notice', 'failed', 'patrol']) assert.ok(kinds.includes(k), k);
  assert.equal(s.needs.find((n) => n.kind === 'step').url, 'https://open.bigmodel.cn/');
  assert.deepEqual(s.recent, []);

  assert.equal((await steps({ action: 'done', id: card.id }, 'console'))[0], 200);
  assert.equal((await api.handle('/flow/action', 'POST', new URLSearchParams(), () => ({ id: 'f1', action: 'ack' }), 'console'))[0], 200);
  assert.equal((await api.handle('/flow/patrol', 'POST', new URLSearchParams(), () => ({ action: 'ack', id: cwd }), 'console'))[0], 200);
  s = await sum();
  assert.deepEqual(s.needs.map((n) => n.kind), ['notice']);
  assert.deepEqual(s.recent.map((r) => r.kind).sort(), ['failed', 'patrol', 'step']);
  assert.ok(s.recent.every((r) => r.ackAt > 0));

  // 重开：卡片、失败单、巡检
  assert.equal((await steps({ action: 'reopen', id: card.id }, 'console'))[0], 200);
  assert.equal((await api.handle('/flow/action', 'POST', new URLSearchParams(), () => ({ id: 'f1', action: 'unack' }), 'console'))[0], 200);
  assert.equal((await api.handle('/flow/patrol', 'POST', new URLSearchParams(), () => ({ action: 'unack', id: cwd }), 'console'))[0], 200);
  s = await sum();
  assert.deepEqual(s.needs.map((n) => n.kind).sort(), ['failed', 'notice', 'patrol', 'step']);
  assert.deepEqual(s.recent, []);

  // 超过 24 小时的「知道了」不能重开；重做自动标的 ack（没有 ackAt）也不算
  const f1 = api._t.jobs().find((j) => j.id === 'f1');
  f1.ack = true; f1.ackAt = Date.now() - 25 * H;
  assert.equal((await api.handle('/flow/action', 'POST', new URLSearchParams(), () => ({ id: 'f1', action: 'unack' }), 'console'))[0], 400);
  delete f1.ackAt;
  assert.equal((await api.handle('/flow/action', 'POST', new URLSearchParams(), () => ({ id: 'f1', action: 'unack' }), 'console'))[0], 400);
  assert.ok(!(await sum()).recent.some((r) => r.id === 'f1'));
  assert.equal(note.kind, 'notice');
});
