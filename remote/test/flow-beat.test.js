'use strict';
// 机制心跳：该响没响、一直不成、过点没跑都要报；刚起的服务、没装的工具不报
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const beatsMod = require('../flow-beat.js');
const { judge } = beatsMod;

const H = 3600e3;
const NOW = Date.UTC(2026, 10, 28, 6, 0); // 北京时间 14:00
const base = { now: NOW, startedAt: NOW - 10 * 24 * H, hasOpencode: true };
const ids = (st, ctx) => judge(st, { ...base, ...ctx }).map((p) => p.id).sort();
const ok = (hAgo, note = '') => ({ at: NOW - hAgo * H, ok: true, okAt: NOW - hAgo * H, note, recent: [] });

const healthy = { 'free-health': ok(10), sweep: ok(20), brief: ok(5), patrol: ok(8) };

test('都正常时不报', () => {
  assert.deepStrictEqual(ids(healthy), []);
});
test('用量、流程和定时任务落盘失败分别提醒，补存后解除', () => {
  for (const id of ['usage-store', 'pipe-store', 'schedule-store']) {
    assert.deepStrictEqual(ids({ ...healthy, [id]: { ok: false, note: '存盘失败' } }), [id]);
    assert.deepStrictEqual(ids({ ...healthy, [id]: ok(0) }), []);
  }
});
test('启动清理账号回收站失败时报告，下一次启动清理成功后解除', () => {
  const id = 'account-trash';
  assert.deepStrictEqual(ids({ ...healthy, [id]: { ok: false, note: '账号回收站清理失败' } }), [id]);
  assert.deepStrictEqual(ids({ ...healthy, [id]: ok(1) }), []);
});
test('体检：跑了但一个都没过 → 报，带上原因和上次成功时间（11-28 体检 12 个全超时就是这种）', () => {
  const st = { ...healthy, 'free-health': { at: NOW - 6 * H, ok: false, okAt: NOW - 30 * H, note: '0/12 个能用：超时', recent: [] } };
  const p = judge(st, base).find((x) => x.id === 'free-health');
  assert.match(p.why, /最近一次没成：0\/12 个能用：超时（上次成功在 30 小时前）/);
});
test('体检：两天多没跑 → 报；没装 OpenCode → 不报', () => {
  const st = { ...healthy, 'free-health': ok(51) };
  assert.deepStrictEqual(ids(st), ['free-health']);
  assert.deepStrictEqual(ids(st, { hasOpencode: false }), []);
});
test('从没跑过：服务刚起不报，起来够久了还没跑才报', () => {
  const st = { brief: ok(5) };
  assert.deepStrictEqual(ids(st, { startedAt: NOW - 2 * H }), []);
  assert.deepStrictEqual(ids(st), ['free-health', 'patrol', 'sweep']);
  assert.match(judge(st, base).find((x) => x.id === 'sweep').why, /一次都没跑过/);
});
test('晨报：中午 12 点前不查（9～12 点是发送窗口），之后超过 27 小时没发才报', () => {
  const st = { ...healthy, brief: ok(28) };
  assert.deepStrictEqual(ids(st), ['brief']);
  assert.deepStrictEqual(ids(st, { now: Date.UTC(2026, 10, 28, 2, 0) }), [], '北京 10 点，还在发送窗口里'); // 晨报 at 是相对 NOW 的 28 小时前，对 10 点来说 24 小时
});
test('报错识别：24 小时里认不出超过 3 次才报（偶尔一次不算）', () => {
  const fail = (hAgo) => ({ t: NOW - hAgo * H, ok: false });
  const st3 = { ...healthy, classify: { at: NOW, ok: false, note: 'codex：weird', recent: [fail(1), fail(2), fail(3)] } };
  assert.deepStrictEqual(ids(st3), []);
  const st4 = { ...healthy, classify: { ...st3.classify, recent: [fail(1), fail(2), fail(3), fail(4), fail(30)] } };
  assert.deepStrictEqual(ids(st4), ['classify']);
  assert.match(judge(st4, base)[0].why, /24 小时里 4 次认不出（例：codex：weird）/);
});
test('失败自动重试：到点过 10 分钟还没重派才报；已重派的不算', () => {
  const jobs = [{ id: 'a', retryAt: NOW - 11 * 60e3 }, { id: 'b', retryAt: NOW - 5 * 60e3 }, { id: 'c', retryAt: NOW - H, retried: 'x1' }];
  const p = judge(healthy, { ...base, jobs });
  assert.deepStrictEqual(p.map((x) => x.id), ['retry']);
  assert.match(p[0].why, /1 单到点没重派：a/);
});
test('定时任务：开着的过点 30 分钟没跑才报；停用的不算', () => {
  const scheds = [{ title: '夜间巡检', on: true, next: NOW - 31 * 60e3 }, { title: '刚过点', on: true, next: NOW - 5 * 60e3 }, { title: '停了', on: false, next: NOW - 9 * H }];
  const p = judge(healthy, { ...base, scheds });
  assert.deepStrictEqual(p.map((x) => x.id), ['sched']);
  assert.match(p[0].why, /1 个过点没跑：「夜间巡检」/);
});
test('记拍：成 / 不成都记，存盘重开还在；同一目录两处打开是同一份（不互相覆盖）', () => {
  const conf = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-beat-'));
  fs.mkdirSync(path.join(conf, 'flow'));
  const a = beatsMod({ CONF_DIR: conf }), b = beatsMod({ CONF_DIR: conf });
  assert.strictEqual(a, b, 'flow.js 和 brief.js 拿到同一份');
  a.beat('sweep', true, '清了 2 个');
  b.beat('free-health', false, '0/3 个能用');
  const disk = JSON.parse(fs.readFileSync(path.join(conf, 'flow', 'beats.json'), 'utf8'));
  assert.deepStrictEqual(Object.keys(disk).sort(), ['free-health', 'sweep']);
  assert.strictEqual(disk['free-health'].ok, false);
  assert.strictEqual(disk['free-health'].okAt, undefined);
  assert.strictEqual(disk.sweep.recent.length, 1);
});
test('flow.js 接上了：心跳检查推提醒，同一个问题一天只推一次', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-bf-')), conf = path.join(home, '.config', 'vpsc');
  fs.mkdirSync(conf, { recursive: true });
  const f = require('../flow.js')({ HOME: home, CONF_DIR: conf, getAi: null }, { noTimers: true });
  f._t.jobs().push({ id: 'r1', status: 'failed', retryAt: Date.now() - H, cwd: '', title: 't', executor: 'codex', log: '' });
  const first = f._t.beatCheck();
  assert.ok(first.some((p) => p.id === 'retry'));
  const evFile = path.join(conf, 'events.jsonl');
  const n1 = fs.existsSync(evFile) ? fs.readFileSync(evFile, 'utf8').split('\n').filter((l) => /机制心跳/.test(l)).length : 0;
  f._t.beatCheck();
  const n2 = fs.existsSync(evFile) ? fs.readFileSync(evFile, 'utf8').split('\n').filter((l) => /机制心跳/.test(l)).length : 0;
  assert.strictEqual(n2, n1, '第二次不再推');
});

test('隔离或代理启动失败后提示，成功启动下一单后解除', () => {
  const state = { ...healthy, 'executor-network': { at: NOW, ok: false, note: '无法初始化回环' } };
  assert.deepEqual(ids(state), ['executor-network']);
  state['executor-network'].ok = true;
  assert.deepEqual(ids(state), []);
});

test('智能挑号样本落盘失败会上报，成功后消除', () => {
  const state = { ...healthy, 'account-pick': { ok: false, note: '账号用量样本保存失败' } };
  assert.deepEqual(ids(state), ['account-pick']);
  state['account-pick'].ok = true;
  assert.deepEqual(ids(state), []);
});
test('飞书仅在已配置且连续断开超过一小时时报，恢复后消警', () => {
  const beat = { 'feishu-ws': { ok: false, at: NOW - H } };
  assert.ok(!ids(beat, { feishuConfigured: true }).includes('feishu-ws'));
  beat['feishu-ws'].at--;
  assert.ok(ids(beat, { feishuConfigured: true }).includes('feishu-ws'));
  assert.ok(!ids(beat, { feishuConfigured: false }).includes('feishu-ws'));
  beat['feishu-ws'].ok = true;
  assert.ok(!ids(beat, { feishuConfigured: true }).includes('feishu-ws'));
});

test('便宜模型判档失败的心跳保留兜底原因，下次判档成功后解除', () => {
  const bad = { router: { ok: false, note: '便宜模型不可用或超时，沿用原判档' } };
  assert.match(judge({ ...healthy, ...bad }, base).find(p => p.id === 'router').why, /沿用原判档/);
  assert.deepEqual(ids({ ...healthy, router: ok(1) }), []);
});

test('闲时 API 限流只留心跳原因，学习文件失败会在恢复后解除提醒', () => {
  const state = { ...healthy, 'idle-auto': { at: NOW, ok: true, note: 'GitHub 限流或权限不足' }, learn: { at: NOW, ok: false, note: '学习文件读不出' } };
  assert.deepStrictEqual(ids(state), ['learn']);
  assert.deepStrictEqual(ids({ ...state, learn: ok(0) }), []);
});
test('业务信号未配置不报，配置后缺拍、退避失败可见，恢复成功解除', () => {
  const failed = { ...healthy, signals: { at: NOW, ok: false, note: '连接失败' } };
  assert.deepEqual(ids(failed), []);
  assert.deepEqual(ids(healthy, { hasSignalFeed: true }), ['signals']);
  assert.deepEqual(ids(failed, { hasSignalFeed: true }), ['signals']);
  assert.deepEqual(ids({ ...healthy, signals: ok(0) }, { hasSignalFeed: true }), []);
});

test('waitFor 放行失败提示原因，后续成功时解除', () => {
  const bad = { ...healthy, waitFor: { ok: false, note: '上游齐了，节点项目已移除' } };
  assert.match(judge(bad, base).find(p => p.id === 'waitFor').why, /节点项目已移除/);
  assert.deepEqual(ids({ ...bad, waitFor: ok(0) }), []);
});

test('打回理由保存失败时心跳提醒', () => {
  assert.deepStrictEqual(ids({ ...healthy, rules: { ok: false, note: '打回理由没写进去' } }), ['rules']);
});

test('起点验收环境出错会报心跳', () => {
  assert.ok(require('../flow-beat.js').judge({verifyBase:{ok:false,note:'起点验收超时'}},{}).some(x => x.id==='verifyBase'));
});
