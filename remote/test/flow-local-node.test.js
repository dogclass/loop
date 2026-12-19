'use strict';
// 只替换宿主进程边界。git 快照、diff、用量、台账、重试与清理均走实际 flow。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { waitFor } = require('./helpers/wait-for.js');
const crypto = require('node:crypto');

const { fixture } = require('./helpers/vps-run.js');
const vpsOnly = { skip: process.platform !== 'linux' && '本机控制面通过 Linux /proc 固定副本目录' };
// board-5 的完整日志基线，时间和随机单号在比较前归一化。
const ended = 'Cursor 结束（退出码 0）', checking = '验收：fixture-check', rejected = '验收没通过（退出码 1）';
const approved = ['验收通过', '等你批准：派单时要求先给你看'];
const endings = {
  read: [ended, '只读任务完成'], write: [ended, checking, ...approved],
  retry: [ended, checking, rejected, 'Cursor（manual） 开始（第 2 轮，修验收问题）', ended, checking, ...approved],
  cascade: [ended, checking, rejected, '验收没过，排队升级续做', '级联升到 mid 档接着做 → <job>'],
  partial: ['这个报错不在已知类型里（不是额度 / 余额 / 限流 / 登录 / 网络），已记为「没认出的报错」：Cursor 出错（退出码 1）：fixture stop',
    '失败：Cursor 出错（退出码 1）：fixture stop', '半截改动已存成补丁（1 个文件），接着做：在这单上「返工」（control rework，批注写「接着做完」）'],
  cancel: ['已取消']
};
const cases = {
  read: ['running','settling','done'], write: ['running','verifying','settling','awaiting'],
  retry: ['running','verifying','running','verifying','settling','awaiting'], cascade: ['running','verifying','settling','awaiting','rejected'],
  partial: ['running','settling','failed'], cancel: ['running','cancelled']
};
for (const stage of ['copy', 'base', 'auto']) test('VPS 准备中可取消复制、起点验收，自动命令超时仍做轮末验收：' + stage,
  vpsOnly, async t => {
    const auto = stage === 'auto';
    let pending, stopped = 0, expire;
    const { list, post, cwd, prompts, recorded } = fixture(t, 'write', {
      hold(proc, phase) {
        if (phase !== (auto ? 'base' : stage)) return false;
        pending = proc;
        proc.kill = () => { stopped++; proc.emit('close', 143); };
        return true;
      },
    });
    if (auto) {
      fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
      const timer = global.setTimeout;
      t.mock.method(global, 'setTimeout', (fn, ms, ...args) => {
        if (ms === 180000) expire = fn;
        return timer(fn, ms, ...args);
      });
    }
    const [code, data] = await post('jobs', { executor: 'cursor', model: 'manual', cwd, prompt: '整理文件',
      mode: 'write', ...(auto ? {} : { verify: 'fixture-check' }), needs_approval: true, retries: 0 });
    assert.equal(code, 200, data.error);
    const j = list[0], end = Date.now() + 8000;
    while (!pending && !recorded.has(j.id) && Date.now() < end) await delay(5);
    try {
      assert.ok(pending, j.log); assert.equal(j.status, 'preparing'); assert.equal(j.proc, pending);
      assert.equal(Boolean(j.verifyBaseAt), stage !== 'copy');
      if (auto) {
        assert.equal(j.verify, 'npm test'); assert.equal(typeof expire, 'function');
        expire();
      } else {
        assert.equal((await post('action', { id: j.id, action: 'cancel' }))[0], 200);
      }
      assert.equal(stopped, 1);
    } finally { if (pending && !stopped) pending.emit('close', 143); }
    while (!recorded.has(j.id) && Date.now() < end) await delay(5);
    assert.ok(recorded.has(j.id), j.log); assert.equal(j.verifyBaseAt, undefined);
    assert.equal(prompts.length, auto ? 1 : 0, j.log);
    assert.equal(j.status, auto ? 'awaiting' : 'cancelled', j.log);
    if (auto) {
      assert.equal(j.verifyBaseSkipped, true); assert.equal(j.verifyBase, undefined);
      assert.match(j.log, /起点验收超时，已跳过，以轮末验收为准[\s\S]*验收：npm test[\s\S]*验收通过/);
    }
  });

for (const [name, sequence] of Object.entries(cases)) test('本机协议往返保留状态、日志和补丁：' + name,
  vpsOnly, async t => {
    let readCopy;
    const { states, prompts, cwd, post, list, recorded, cancel, f } = fixture(t, name, name === 'read' ? {
      execute(wt) {
        readCopy = ['work/.git/HEAD', 'base.git', 'client.git'].map(file => fs.existsSync(path.join(path.dirname(wt), file)));
      },
    } : {});
    const [code, result] = await post('jobs', { executor: 'cursor', model: 'manual', cwd, title: '回归', prompt: '回归',
      mode: name === 'read' ? 'read' : 'write', verify: 'fixture-check', save_verify: true, needs_approval: true, retries: 1 });
    assert.equal(code, 200, result.error);
    const j = list[0];
    await waitFor(async () => {
      if (name === 'cancel' && j.status === 'running') await cancel(j.id);
      return recorded.has(j.id) && (name !== 'cascade' || j.cascadeNext || j.autoRework?.state === 'failed');
    }, { timeout: 8000, step: 5 }).catch(() => {});
    assert.ok(recorded.has(j.id), j.log);
    assert.deepEqual(states, ['queued','preparing', ...sequence], j.log);
    if (name === 'partial' || name === 'cancel')
      assert.deepEqual(j.segs.map(s => s.tok), [{ in: j.tok.in, out: j.tok.out, cache: j.tok.cached }]);
    let normalized = j.log.trimEnd().replace(/^\[\d+:\d+:\d+\] /gm, '');
    for (const row of list) normalized = normalized.replaceAll(row.id, '<job>');
    const prefix = ['模型：manual（指定模型）', '自动挑 cursor 账号 default：额度未知，按默认估算'];
    if (name !== 'read') prefix.push('起点验收：fixture-check', '附上了开工前须知：验收命令、长命令');
    assert.deepEqual(normalized.split('\n'), [...prefix, 'Cursor（manual） 开始', ...endings[name]]);
    if (name === 'read') {
      assert.deepEqual(readCopy, [true, false, false], '只读单只建一份供执行者查询的 Git 元数据');
      assert.doesNotMatch(prompts[0], /ffmpeg -nostdin/);
    }
    else assert.match(prompts[0], /本单连续 15 分钟没输出[\s\S]*ffmpeg -nostdin/);
    for (const extra of prompts.slice(1)) assert.doesNotMatch(extra, /ffmpeg -nostdin|分钟没输出/);
    if (name === 'retry') assert.match(prompts[1], /^验收命令 `fixture-check` 没通过（退出码 1）/);
    if (name === 'cascade') {
      await waitFor(() => recorded.has(list[1]?.id), { timeout: 8000, step: 5 }).catch(() => {});
      assert.ok(recorded.has(list[1]?.id), list[1]?.log);
      assert.equal(list[1]?.status, 'awaiting', list[1]?.log);
    }
    if (!['read','cancel'].includes(name)) {
      const bytes = Buffer.from('diff --git a/text b/text\nindex 90be1f3..294186e 100644\n--- a/text\n+++ b/text\n@@ -1 +1 @@\n-before\n+after\n');
      assert.equal(j.sha256, crypto.createHash('sha256').update(bytes).digest('hex'));
      assert.equal(j.files.length, 1); assert.equal(j.files[0].path, 'text');
    }
    assert.equal(j.tmp, null); assert.equal(f._t.jobs()[0].id, result.id);
  });

for (const scenario of ['换模型', '备用', '两次返工']) test('执行路径的分段与两份落盘记录一致：' + scenario,
  { skip: process.platform !== 'linux' }, async t => {
    const { cwd, conf, post, list, recorded } = fixture(t, scenario);
    async function run() {
      const write = scenario === '两次返工';
      const [code, r] = await post('jobs', { executor: write ? 'cursor' : 'opencode', ...(write ? { model: 'manual' } : {}),
        cwd, title: '回归', prompt: '回归', mode: write ? 'write' : 'read', verify: write ? 'fixture-check' : '', retries: 2, needs_approval: true });
      assert.equal(code, 200, r.error);
      const j = list.find(j => j.id === r.id), until = Date.now() + 8000;
      while (!recorded.has(j.id) && Date.now() < until) await delay(5);
      assert.ok(recorded.has(j.id), j.log);
      assert.ok(['awaiting', 'done'].includes(j.status), j.log);
      const compact = j.segs.map(({ model, why, round, tok }) => ({ model, why, round, tok }));
      for (const name of ['ledger', 'usage']) {
        const row = fs.readFileSync(path.join(conf, 'flow', name + '.jsonl'), 'utf8').trim().split('\n').map(JSON.parse).find(r => r.kind === 'job' && r.id === j.id);
        assert.deepEqual([row.modelReq, row.model, row.segs], [compact[0].model, compact.at(-1).model, compact]);
      }
      return j;
    }
    const j = await run();
    const why = scenario === '换模型' ? ['start', 'pay', 'free-limit'] : scenario === '备用' ? ['start', 'unavailable'] : ['start', 'round', 'round'];
    assert.deepEqual(j.segs.map(s => s.why), why);
    assert.deepEqual(j.segs.map(s => s.round), why.map((_, i) => scenario === '两次返工' ? i + 1 : 1));
    assert.deepEqual(j.segs.map(s => s.tok), why.map((_, i) => ({ in: (i + 1) * 10, out: i + 1, cache: i + 1 })));
    for (const [key, total] of [['in', 'in'], ['out', 'out'], ['cache', 'cached']])
      assert.equal(j.segs.reduce((n, s) => n + s.tok[key], 0), j.tok[total]);
    if (scenario === '换模型') {
      const next = await run();
      assert.deepEqual(next.segs.map(s => s.why), ['start', 'cooling']);
      assert.deepEqual(next.segs[0].tok, { in: 0, out: 0, cache: 0 });
    }
  });

test('付费没钱换免费后失败：账本、详情、队伍视图同价，坏成绩只归免费模型',
  { skip: process.platform !== 'linux' }, async t => {
    const { f, cwd, conf, post, list, recorded } = fixture(t, '余额不足后失败');
    const paid = 'deepseek/deepseek-flash', free = 'opencode/a-free';
    fs.writeFileSync(path.join(conf, 'flow/subs.json'), JSON.stringify({ prices: { [paid]: [1e6, 1e6, 1e6] } }));
    const [code, r] = await post('jobs', { executor: 'opencode', level: 'mid', cwd, title: '回归', prompt: '回归', mode: 'read' });
    assert.equal(code, 200, r.error);
    const j = list.find(j => j.id === r.id), until = Date.now() + 8000;
    while (!recorded.has(j.id) && Date.now() < until) await delay(5);
    assert.ok(recorded.has(j.id), j.log);
    assert.equal(j.status, 'failed');
    assert.deepEqual(j.segs.map(s => [s.model, s.why, s.tok]), [
      [paid, 'start', { in: 10, out: 1, cache: 1 }], [free, 'pay', { in: 20, out: 2, cache: 2 }]]);
    assert.deepEqual(j.tok, { in: 30, out: 3, cached: 3 });
    const get = async route => (await f.handle(route, 'GET', new URLSearchParams({ id: j.id }), null, 'console'))[1];
    assert.equal((await get('/flow/job')).cost, 12);
    assert.equal((await get('/flow/team')).items.find(item => item.id === j.id).cost, 12);
    assert.equal((await f.ledger.report()).periods[0].groups.find(g => g.key === 'total').cost, 12);
    const usage = require('../flow-usage.js')({ CONF_DIR: conf });
    assert.deepEqual(await usage.modelStats(), new Map([['opencode|' + free + '|mid', { n: 1, bad: 1 }]]));
  });

for (const check of ['持续改动', '改回', '只跑红线']) test('锁定文件在验收命令前检查：' + check,
  { skip: process.platform !== 'linux' }, async t => {
    const restored = check !== '持续改动';
    const { f, cwd, post, list, recorded, prompts } = fixture(t, restored ? '改回锁定文件' : '改锁定文件');
    if (check === '只跑红线') {
      fs.mkdirSync(path.join(cwd, '.vpsc'));
      fs.writeFileSync(path.join(cwd, '.vpsc/redlines.json'), JSON.stringify({ version: 1,
        rules: [{ id: 'core', title: '核心', keywords: ['改代码'], verify: ['fixture-check'] }] }));
    } else f.cfg().verify[cwd] = 'fixture-check';
    const [rc, result] = await post('jobs', { cwd, executor: 'cursor', model: 'manual', prompt: '改代码', mode: 'write',
      lock: ['text'], pre_review: false, retries: 1 });
    assert.equal(rc, 200, result.error);
    const j = list[0], end = Date.now() + 8000;
    while (!recorded.has(j.id) && Date.now() < end) await delay(5);
    assert.equal(j.round, 2, j.log);
    assert.match(prompts[1], /不许改验收文件 text，改回原样，改代码让它通过/);
    // 队伍视图「通讯」：系统发给执行者的验收打回记一条（归「系统」栏）
    assert.deepEqual([j.msgs?.[0]?.kind, j.msgs?.[0]?.from, j.msgs?.[0]?.to], ['sys', 'sys', 'cursor']);
    assert.match(j.msgs[0].text, /^验收没过，打回重做（第 2 轮）：\n[\s\S]*不许改验收文件 text/);
    assert.equal((j.log.match(/\] (?:红线)?验收：fixture-check/g) || []).length, restored ? 1 : 0);
    if (restored) {
      assert.equal(j.status, 'done', j.log);
      assert.equal(require('../flow-verify.js').passed(j), true);
    }
    else {
      assert.equal(j.status, 'awaiting', j.log);
      assert.ok(j.risk.includes('改了锁定的验收文件：text'));
    }
  });

test('VPS 识别登录错误后拒绝含上游原文的二进制补丁', async t => {
  if (process.platform !== 'linux') return;
  const { cwd, post, finished, list, f, conf } = fixture(t, '上游报文');
  const [code] = await post('jobs', { executor: 'cursor', model: 'manual', cwd, title: '隐私', prompt: '检查', mode: 'write' });
  assert.equal(code, 200); await finished;
  const [j] = list; assert.equal(j.status, 'failed'); assert.match(j.error, /401/);
  assert.equal(j.sha256, undefined); assert.equal(fs.existsSync(path.join(conf, 'flow', j.id + '.patch')), false);
  f._t.saveNow();
  assert.ok(!fs.readFileSync(path.join(conf, 'flow/jobs.json'), 'utf8').includes('fixture-private-provider-response'));
});

test('VPS 验收输出里长得像邮箱的打码后照常判验收，原文不进工作流记录', async t => {
  if (process.platform !== 'linux') return;
  const { cwd, post, finished, list, f, conf } = fixture(t, '验收私密');
  const [code] = await post('jobs', { executor: 'cursor', model: 'manual', cwd, title: '验收', prompt: '检查',
    mode: 'write', retries: 0, verify: 'fixture-check' });
  assert.equal(code, 200); await finished; assert.notEqual(list[0].status, 'ok'); // 验收退出码 1：没过，不再因「像邮箱」整单作废
  assert.ok(JSON.stringify(list[0]).includes('[已打码]'));
  f._t.saveNow();
  assert.ok(!fs.readFileSync(path.join(conf, 'flow/jobs.json'), 'utf8').includes('example.invalid'));
});

test('VPS 核对结构化错误的独立响应正文字段', async t => {
  if (process.platform !== 'linux') return;
  const { cwd, post, finished, list, conf } = fixture(t, '结构化报文');
  const [code] = await post('jobs', { executor: 'cursor', model: 'manual', cwd, title: '隐私', prompt: '检查', mode: 'write' });
  assert.equal(code, 200); await finished;
  assert.equal(list[0].status, 'failed');
  assert.equal(fs.existsSync(path.join(conf, 'flow', list[0].id + '.patch')), false);
});

test('VPS 隔离启动报错的原文不进心跳和任务详情', async t => {
  if (process.platform !== 'linux') return;
  const { cwd, post, finished, list, f, conf } = fixture(t, '隔离启动失败');
  const [code] = await post('jobs', { executor: 'cursor', model: 'manual', cwd, prompt: '检查', mode: 'write' });
  assert.equal(code, 200); await finished;
  assert.match(list[0].error, /隔离启动失败/);
  f._t.saveNow();
  assert.ok(!fs.readFileSync(path.join(conf, 'flow/jobs.json'), 'utf8').includes('fixture-private-stderr'));
  assert.ok(!JSON.stringify(f._t.beatMod.state()).includes('fixture-private-stderr'));
});
