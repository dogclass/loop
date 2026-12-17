'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const flow = require('../flow');

// 11-28 用户：「第一个额度不够自动切换下一个」。没指定账号时当前号不够就换，闸门也看全部账号。
function setup(t, left, quota) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(process.platform === 'win32' ? os.homedir() : os.tmpdir(), 'vpsc-acc-')));
  // Windows：子进程刚退出时文件句柄可能还没放，删目录偶发 ENOTEMPTY（CI windows 实例），重试几次
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  fs.mkdirSync(path.join(dir, 'conf', 'flow'), { recursive: true });
  const ai = {
    list: async () => ({ accounts: Object.keys(left).map((slot) => ({ slot, loggedIn: true, current: slot === 'default' })) }),
    quota: quota || (async (_, slot) => (left[slot] === null ? null : { data: { five_hour: { percent: 100 - left[slot] }, weekly: { percent: 0 }, reached: left[slot] <= 0 } })),
  };
  const api = flow({ HOME: dir, CONF_DIR: path.join(dir, 'conf'), getAi: () => ai }, { noTimers: true });
  return { ...api._t, api, dir };
}
const job = (extra) => ({ id: 'j' + Math.random().toString(36).slice(2, 7), executor: 'codex', mode: 'write', pick: { level: 'heavy' }, log: '', ...extra });

test('没指定账号：闸门与派单都选放得下的号，日志解释余量', async (t) => {
  const T = setup(t, { default: 0, b: 64, c: 98 });
  const j = job();
  assert.equal(await T.quotaGate(j), true, '别的号还有额度就不排队');
  await T.chooseAccount(j);
  assert.equal(j.useAcc, 'c');
  assert.match(j.log, /自动挑 codex 账号 c.*剩 98%/);
});

test('没指定账号：当前号与最优号差不多就沿用', async (t) => {
  const T = setup(t, { default: 97, c: 98 });
  const j = job();
  await T.chooseAccount(j);
  assert.equal(j.useAcc, 'default');
});

test('只有当前号额度查不到也能接重单', async (t) => {
  const T = setup(t, { default: null, c: 1 });
  const j = job();
  await T.chooseAccount(j);
  assert.equal(j.useAcc, 'default');
});

test('所有号都不够才排队；指定了账号只看那个号', async (t) => {
  const T = setup(t, { default: 3, b: 5 });
  assert.equal(await T.quotaGate(job()), false);
  const T2 = setup(t, { default: 0, b: 90 });
  assert.equal(await T2.quotaGate(job({ account: 'default' })), false);
  assert.equal(await T2.quotaGate(job({ account: 'b' })), true);
});

test('并发两单原子预留；只读预览不占号，完单释放预留', async (t) => {
  const T = setup(t, { default: 20, b: 20 });
  const a = job(), b = job(), url = new URLSearchParams({ executor: 'codex', level: 'heavy' });
  const preview = async () => (await T.api.handle('/flow/account-rank', 'GET', url, null, 'mcp'))[1];
  assert.equal((await preview()).slot, 'default');
  assert.deepEqual(await Promise.all([T.quotaGate(a, true), T.quotaGate(b, true)]), [true, true]);
  assert.notEqual(a.useAcc, b.useAcc);
  assert.equal((await preview()).slot, null);
  await T.api.accounts.finish(a, false);
  assert.equal((await preview()).slot, a.useAcc);
});

test('中途触顶跳过已试、冷却和过期账号，指定账号不换', async (t) => {
  const T = setup(t, { default: 90, cool: 99, expired: 98, b: 60 });
  const j = job({ useAcc: 'default', sid: 'old', prompt: '继续' });
  T.coolSet('codex:cool', Date.now() + 3600e3, '测试');
  T.api.markAuth('codex', 'expired', '401 Unauthorized');
  assert.equal(await T.quotaSwitch(j, 'Your workspace is out of credits'), true);
  assert.equal(j.useAcc, 'b'); assert.equal(j.sid, '');
  assert.match(j.log, /换账号 b/);
  assert.equal(await T.quotaSwitch(job({ account: 'default' }), 'Your workspace is out of credits'), false);
});

// 12-07 实例：第 8a 批返工单在反重力 default 号上报「Individual quota reached … Resets in 2h30m18s」直接失败，
// 另一个号 projects1 还剩 100% 却没换过去。反重力要和 Codex 一样：按报错里的恢复时间冷却这个号，换别的号接着做。
test('反重力中途额度用完：按 Resets in 冷却这个号，换另一个号接着做；号都用完才停', async (t) => {
  const T = setup(t, { default: null, projects1: null }, async () => null);
  const AGY = 'error: Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h30m18s. (response may be truncated) AGY_ERROR:';
  const j = job({ executor: 'agy', useAcc: 'default', sid: 'old', prompt: '继续' });
  const t0 = Date.now();
  assert.equal(await T.quotaSwitch(j, AGY), true);
  assert.equal(j.useAcc, 'projects1'); assert.equal(j.sid, '');
  assert.match(j.log, /反重力 账号 default 额度用完（约 \d\d:\d\d 恢复），换账号 projects1 接着做/);
  const cool = JSON.parse(fs.readFileSync(path.join(T.dir, 'conf', 'flow', 'cooldown.json'), 'utf8'))['agy:default'];
  assert.ok(Math.abs(cool.until - (t0 + (2 * 3600 + 30 * 60 + 18) * 1e3)) < 60e3, '冷却到报错里写的恢复时间');
  assert.equal(await T.quotaSwitch(j, AGY), false, '两个号都用完了');
  assert.match(j.log, /反重力 账号 projects1 额度用完.*其余账号也放不下，停下/);
  // 指定了账号：只冷却，不换
  assert.equal(await T.quotaSwitch(job({ executor: 'agy', account: 'projects1' }), AGY), false);
  // Codex 的报错样本不会让反重力换号
  assert.equal(await T.quotaSwitch(job({ executor: 'agy', useAcc: 'default' }), 'You have hit your usage limit'), false);
});

test('配置自动接手只接受签名窗口，签名绑定开关值', async (t) => {
  const { api, dir } = setup(t, { default: 90 });
  const sign = require('./fixtures/window').testWindow(path.join(dir, 'conf'));
  const body = { action: 'chat-auto-switch', id: 'off' };
  const post = async (body, source, route = '/flow/chat-auto-switch') => (await api.handle(route, 'POST', null, async () => body, source))[0];
  for (const src of ['client', 'console', 'mcp']) assert.equal(await post(body, src), 403);
  const signed = sign(body);
  assert.equal(await post({ ...signed, id: 'on' }, 'client'), 403);
  assert.equal(await post(signed, 'client', '/flow/window-action'), 200);
  assert.equal(api.cfg().chatAutoSwitch, false);
});

test('轻单中途触顶，备选号接近留底仍可续跑；不再试已经用光的号', async (t) => {
  const T = setup(t, { default: 0, b: 1, empty: 0 });
  const j = job({ pick: { level: 'light' }, useAcc: 'default', prompt: '轻单' });
  assert.equal(await T.quotaSwitch(j, 'Your workspace is out of credits'), true);
  assert.equal(j.useAcc, 'b');
  assert.equal(await T.quotaSwitch(j, 'Your workspace is out of credits'), false);
});

test('闸门的唤醒时间来自能同时满足五小时和周留底的账号', async (t) => {
  const now = Date.now(), H = 3600e3;
  const T = setup(t, { a: 0, b: 0 }, async (_, slot) => ({ data: {
    five_hour: { percent: 96, resetsAt: now + (slot === 'a' ? 1 : 4) * H },
    weekly: { percent: slot === 'a' ? 99 : 40, resetsAt: now + 24 * H },
  } }));
  const j = job();
  assert.equal(await T.quotaGate(j), false);
  assert.equal(j.holdUntil, now + 4 * H);
  assert.match(j.log, /先排队.*最早/);
});

test('额度排队在事件写入完成后返回，重复检查只记一次', async t => {
  const T = setup(t, { default: 0 });
  const j = job();
  const order = [];
  t.mock.method(fs, 'appendFile', (file, data, done) => {
    assert.equal(path.basename(file), 'events.jsonl');
    assert.equal(JSON.parse(data).sid, j.id);
    setImmediate(() => { order.push('事件写完'); done(null); });
  });
  assert.equal(await T.quotaGate(j), false);
  order.push('闸门返回');
  assert.equal(await T.quotaGate(j), false);
  assert.deepEqual(order, ['事件写完', '闸门返回']);
});

test('「out of credits」没写恢复时间：按查到的真实重置时间冷却，不再死等 5 小时', async (t) => {
  const now = Date.now(), H = 3600e3;
  const T = setup(t, { a: 0, b: 0 }, async (_, slot) => ({ data: {
    five_hour: { percent: 100, resetsAt: now + (slot === 'a' ? 0.75 : 2) * H }, weekly: { percent: 40, resetsAt: now + 48 * H } } }));
  const j = job({ useAcc: 'a', prompt: '重单' });
  assert.equal(await T.quotaSwitch(j, 'Your workspace is out of credits'), false);
  const cool = JSON.parse(fs.readFileSync(path.join(T.dir, 'conf', 'flow', 'cooldown.json'), 'utf8'))['codex:a'].until;
  assert.ok(Math.abs(cool - (now + 0.75 * H)) < 5000, '应按 45 分钟后的真实重置');
  const T2 = setup(t, { a: 0 }, async () => ({ data: { five_hour: { percent: 30 }, weekly: { percent: 10 } } }));
  await T2.quotaSwitch(job({ useAcc: 'a' }), 'Your workspace is out of credits');
  const cool2 = JSON.parse(fs.readFileSync(path.join(T2.dir, 'conf', 'flow', 'cooldown.json'), 'utf8'))['codex:a'].until;
  assert.ok(cool2 - Date.now() > 4.9 * H, '看不出哪个窗口用光就照旧 5 小时');
});

test('报错写的恢复时间比额度接口的真实重置晚（UTC 当本地时区），按真实重置', async (t) => {
  const now = Date.now(), H = 3600e3;
  const T = setup(t, { a: 0 }, async () => ({ data: { five_hour: { percent: 100, resetsAt: now + 0.1 * H }, weekly: { percent: 40, resetsAt: now + 48 * H } } }));
  const later = new Date(now + 8.1 * H).toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
  await T.quotaSwitch(job({ useAcc: 'a' }), "You've hit your usage limit. try again at " + later + '.');
  const cool = JSON.parse(fs.readFileSync(path.join(T.dir, 'conf', 'flow', 'cooldown.json'), 'utf8'))['codex:a'].until;
  assert.ok(Math.abs(cool - (now + 0.1 * H)) < 5000);
});

test('额度查不到时先选放得下的号，超时和反重力令牌过期仍可兜底', async t => {
  const known = { percent: 75, resetsAt: Date.now() + 7 * 86400e3 };
  for (const [executor, error, detail] of [['codex', 'query_failed', '超时'], ['agy', 'token_expired', '401'], ['agy', 'query_failed', '401']]) {
    const T = setup(t, { default: null, b: 25 }, async (_, slot) => slot === 'default' ? { error, detail }
      : { data: executor === 'agy' ? { groups: [{ model: '测试', percent: 80 }] } : { weekly: known } });
    const levels = ['light', 'mid', 'heavy'];
    for (const level of levels) {
      const fields = { executor, model: '测试', pick: { level } };
      const r = await T.chooseAccount(job(fields));
      assert.equal(r.slot, 'b');
      assert.match(r.ranked.find(a => a.slot === 'default').reason, /额度查不到/);
    }
    T.coolSet(executor + ':b', Date.now() + 3600e3, '测试');
    for (const level of levels) {
      const r = await T.chooseAccount(job({ executor, model: '测试', pick: { level } }));
      assert.equal(r.slot, 'default');
      assert.match(r.reason, /额度查不到/);
    }
  }
});

test('额度返回没登录就禁用，只有 Codex 登录查询失败才按过期账号处理', async t => {
  let error = 'not_logged_in';
  const T = setup(t, { default: null, b: null }, async (_, slot) =>
    slot === 'default' ? { error, detail: '401 Unauthorized' } : { error: 'query_failed', detail: '超时' });
  await assert.rejects(T.chooseAccount(job({ account: 'default' })), /账号没登录/);
  error = 'query_failed';
  const r = await T.chooseAccount(job());
  assert.equal(r.slot, 'b');
  assert.equal(r.ranked.find(a => a.slot === 'default').eligible, false);
  assert.match((await T.chooseAccount(job({ account: 'default' }))).reason, /登录.*过期/);
  const only = setup(t, { default: null }, async () => ({ error, detail: '401 Unauthorized' }));
  assert.equal((await only.chooseAccount(job())).slot, 'default');
});

test('Codex 空间停用冷却一天并换号，分诊按最早恢复的账号重试', async t => {
  const now = Date.now(), H = 3600e3;
  t.mock.method(Date, 'now', () => now);
  const error = 'unexpected status 402 Payment Required: {"detail":{"code":"deactivated_workspace"}}';
  const T = setup(t, { a: 0, b: 100 }, async (_, slot) => ({ data: { five_hour: { percent: slot === 'a' ? 100 : 0, resetsAt: now + H } } }));
  const j = job({ useAcc: 'a', prompt: '继续' });
  assert.equal(await T.quotaSwitch(j, error), true);
  assert.equal(j.useAcc, 'b');
  T.coolSet('model:测试', now + H, '测试');
  for (const hours of [24, 2]) {
    if (hours === 2) T.coolSet('codex:b', now + hours * H, '测试');
    const failed = job({ error, status: 'failed' });
    T.triage(failed);
    assert.equal(failed.triage, 'codex_quota');
    assert.equal(failed.retryAt, now + hours * H + 60e3);
  }
  const pinned = job({ account: 'a', useAcc: 'a' });
  assert.equal(await T.quotaSwitch(pinned, 'deactivated_workspace'), false);
  assert.match(pinned.log, /空间停用.*指定了账号/);
});
