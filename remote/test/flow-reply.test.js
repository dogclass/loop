'use strict';
// 第 7 批 A：回复闭环的本机部分。看板用假清单、假模型和假云端回复接口，不连外网
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const board = require('../board.js');
const replies = require('../flow-reply.js');

const start = Date.UTC(2026, 11, 18, 4), DAY = 864e5;
const FEED = 'https://example.invalid/v1/feed';
const TEMPLATE = '你反馈的『下单失败』已经修好并上线，谢谢反馈。';
const FOLLOWUP = '之前说修好了，其实还有问题，这次已经再修了。';
const GOOD = '你反馈的下单失败问题已经修好，谢谢反馈。';
// 云端清单 v3 的信号项：refs / people / replied 是数量，replyHook 只说来源有没有设回调
const item = (id, more = {}) => ({ id, at: start, source: 'shop', kind: 'error', severity: 'warn', fingerprint: 'shop:order',
  title: '下单失败', summary: '下单接口返回 E1001', metrics: { count: 3 }, refs: 2, people: 3, replied: 0, replyHook: true,
  needsRaw: false, audience: 'tech', labels: [], ...more });

function rig(t, extra = {}) {
  const conf = fs.mkdtempSync(path.join(os.tmpdir(), 'board-reply-')), dir = path.join(conf, 'board');
  const s = { time: start, queue: [], jobs: [], models: [], sent: [], beats: [],
    model: async () => ({ text: GOOD }),
    send: async body => ({ mode: body.mode, sentAt: s.time, delivered: 2, failed: 0, pending: 0, error: '', replied: 2 }) };
  let seq = 0;
  const options = { dir, now: () => s.time, projectDir: d => d, executors: ['codex'], jobs: () => s.jobs,
    create: (fields, link) => { const j = { ...fields, ...link, id: 'job' + s.jobs.length, status: 'queued' }; s.jobs.push(j); return j; },
    defaultPerson: () => '值班人', signalFeed: () => FEED, signalToken: () => 'lc1_device',
    verifyWindow: b => { if (b.windowProof !== 'ok') throw Error('签名不对'); },
    signalFetch: async () => {
      const items = s.queue.splice(0);
      seq += items.length;
      return { ok: true, json: async () => ({ v: 1, items, next: seq ? String(seq) : '' }) };
    },
    generateTextDetailed: (...a) => { s.models.push(a); return s.model(...a); },
    redactForText: x => String(x),
    onSignalReply: async body => { s.sent.push(body); return s.send(body); },
    onSignalFixed: async () => ({ state: 'watching', round: 1, mode: 'release', liveAt: s.time, until: s.time + 3 * DAY }),
    signalBeat: (ok, note) => s.beats.push({ ok, note }), ...extra };
  s.api = board(options);
  s.restart = async () => { await s.api.close(); s.api = board(options); };
  t.after(async () => { await s.api.close(); fs.rmSync(conf, { recursive: true, force: true }); });
  s.call = (route, body, actor = 'console') => {
    const u = new URL('/board/' + route, 'https://example.invalid');
    return s.api.handle(u.pathname, body ? 'POST' : 'GET', u.searchParams, () => body, actor);
  };
  s.get = async (actor = 'console') => (await s.call('ticket?id=BD-1', undefined, actor))[1];
  s.act = async (body, actor = 'console') => {
    const tk = await s.get();
    return s.call('ticket', { id: tk.id, ifVersion: tk.version, windowProof: 'ok', ...body }, actor);
  };
  s.pull = async (...items) => { s.queue.push(...items); s.time += 600000; await s.api.pullSignals(); };
  s.close = async (from = ['todo', 'doing', 'review']) => {
    for (const status of [...from, 'done']) {
      const [code, body] = await s.act({ action: 'move', status });
      assert.equal(code, 200, status + ' ' + body.error);
    }
  };
  // 起草在看板写队列外跑：轮询等草稿落盘，带截止时间
  s.drafted = async () => {
    const end = Date.now() + 10000;
    let tk;
    while (!(tk = await s.get()).signal.reply?.draft && Date.now() < end) await new Promise(r => setImmediate(r));
    assert.ok(tk.signal.reply?.draft, '没等到回复草稿');
    return tk;
  };
  return s;
}

test('进 done 时起草：证据只给信号标题摘要、合入单和验证结果，账本名目 reply；没回执也不是 person 不起草', async t => {
  const s = rig(t);
  await s.pull(item('p_a.1'));
  let tk = await s.get();
  assert.deepEqual([tk.signal.refs, tk.signal.people, tk.signal.replied, tk.signal.replyHook], [2, 3, 0, true]);
  assert.equal((await s.act({ action: 'update', description: '内部描述 DESC-PRIVATE' }))[0], 200);
  await s.close();
  tk = await s.drafted();
  assert.equal(tk.status, 'done');
  assert.deepEqual([tk.signal.reply.draft, tk.signal.reply.draftBy, tk.signal.reply.mode, tk.signal.reply.sentAt], [GOOD, 'model', 'fixed', null]);
  assert.equal(tk.signal.drafting, undefined);
  assert.deepEqual([tk.signal.canReply, tk.signal.replyCount, tk.signal.replyVerified], [true, 2, false]);
  assert.equal(s.models.length, 1);
  const [kind, input, ctx] = s.models[0];
  assert.equal(kind, 'reply');
  assert.equal(ctx.ledgerAction, 'reply');
  const evidence = JSON.parse(input);
  assert.deepEqual(Object.keys(evidence), ['信号标题', '信号摘要', '合入单标题', '提交说明', '已通过上线验证']);
  assert.deepEqual([evidence.信号标题, evidence.信号摘要, evidence.已通过上线验证], ['下单失败', '下单接口返回 E1001', '否']);
  assert.doesNotMatch(input, /DESC-PRIVATE|BD-1/);
  assert.equal(s.sent.length, 0, '起草不自动发送');

  assert.equal(replies.shouldDraft({ refs: 0, audience: 'tech', source: 'shop', kind: 'error', feed: FEED }), false);
  assert.equal(replies.shouldDraft({ refs: 0, audience: 'person' }), true);
  assert.equal(replies.shouldDraft({ refs: 0, audience: 'tech', source: 'mail', kind: 'mail' }), true, '本机邮件插件来的只出草稿');
  const quiet = rig(t);
  await quiet.pull(item('p_b.1', { refs: 0, people: 0 }));
  await quiet.close();
  const done = await quiet.get();
  assert.equal(done.status, 'done');
  assert.equal(done.signal.drafting, undefined);
  assert.equal(done.signal.reply, undefined);
  assert.equal(done.signal.people, null, '没有 who 的显示「—」，不按次数猜人数');
});

test('模型不可用、抛错或核对没过（超长、链接、邮箱、手机号、陌生标识符、内部单号、承诺时间）都退回固定模板', async t => {
  const tk = { title: '下单失败', signal: { title: '下单失败', summary: '下单接口返回 E1001', refs: 2 } };
  const job = { title: '修复下单接口', commitMsg: '修复下单接口 E1001 返回值', cwd: '/repo' };
  const deps = gen => ({ generateTextDetailed: gen, publicSignalText: () => true, redactForText: x => x });
  const draft = (text, signal = tk.signal) => replies.draftReply({ ...tk, signal }, job, deps(async () => ({ text })));
  for (const gen of [undefined, async () => null, async () => ({}), async () => { throw Error('模型不可用'); }]) {
    const r = await replies.draftReply(tk, job, deps(gen));
    assert.deepEqual([r.draft, r.draftBy, r.mode], [TEMPLATE, 'template', 'fixed']);
  }
  const ok = await draft('你反馈的下单失败（E1001）已经修好，谢谢反馈。');
  assert.equal(ok.draftBy, 'model', '证据里有的标识符可以提');
  for (const bad of ['已修好' + '好'.repeat(198), '下单失败已修好，详见 https://pay.example.org/a', '下单失败已修好，详见 www.example.cn',
    '下单失败已修好，有问题联系 a@b.cn', '下单失败已修好，电话 138-0013-8000', '下单失败已修好，问题出在 OrderSvc',
    '下单失败已修好，见 order.js', '下单失败已修好（BD-12）', '下单失败已修好，回执 rr_abcdefghijklmnop', '下单失败已修好，由 deepseek 处理',
    '下单失败已修好，预计明天上线', '下单失败已修好，3 天内上线', 'Fixed, thanks.', '下单失败还没有修好', '']) {
    const r = await draft(bad);
    assert.deepEqual([r.draft, r.draftBy], [TEMPLATE, 'template'], bad);
  }
  assert.equal(replies.checkDraft('下单失败已修好。', 'E1001'), '下单失败已修好。');
  assert.equal(replies.checkDraft('下单失败的 E1002 已修好。', 'E1001'), '');
  // 标题本身不能用时模板退成「这个问题」
  const odd = await replies.draftReply({ title: '', signal: { title: '查 a@b.cn 的单', refs: 1 } }, null, deps(async () => null));
  assert.equal(odd.draft, '你反馈的『这个问题』已经修好并上线，谢谢反馈。');
  // 复发后再修：正文必须带固定那句话，否则退模板
  const again = { ...tk.signal, followup: true };
  assert.deepEqual([(await draft(GOOD, again)).draft, (await draft(GOOD, again)).mode], [FOLLOWUP, 'followup']);
  const said = await draft('下单失败：' + FOLLOWUP + '谢谢反馈。', again);
  assert.deepEqual([said.draftBy, said.mode], ['model', 'followup']);
});

test('看板里模型抛错也照常关单并出模板草稿', async t => {
  const s = rig(t);
  s.model = async () => { throw Error('网关不可用'); };
  await s.pull(item('p_a.1'));
  await s.close();
  const tk = await s.drafted();
  assert.equal(tk.status, 'done');
  assert.deepEqual([tk.signal.reply.draft, tk.signal.reply.draftBy], [TEMPLATE, 'template']);
});

test('没设回调或 refs=0 只能复制：不给发送，接口拒绝且不连云端；「不回复」收起发送', async t => {
  for (const more of [{ replyHook: false }, { refs: 0, people: 0, audience: 'person' }]) {
    const s = rig(t);
    await s.pull(item('p_a.1', more));
    await s.close();
    const tk = await s.drafted();
    assert.equal(tk.signal.reply.draft, GOOD, '草稿照出，给人复制');
    assert.deepEqual([tk.signal.canReply, tk.signal.replyCount], [false, 0], JSON.stringify(more));
    const [status] = await s.act({ action: 'signal-reply', mode: 'fixed' });
    assert.equal(status, 409);
    assert.equal(s.sent.length, 0);
  }
  const s = rig(t);
  await s.pull(item('p_a.1'));
  await s.close();
  await s.drafted();
  const [status, tk] = await s.act({ action: 'signal-no-reply' });
  assert.equal(status, 200);
  assert.deepEqual([tk.signal.reply.dismissed, tk.signal.canReply], [true, false]);
  assert.equal((await s.act({ action: 'signal-reply', mode: 'fixed' }))[0], 409);
  assert.equal(s.sent.length, 0);
});

test('发送要窗口签名；手机、飞书、主控只能看草稿和复制。云端晚到的投递结果补记到原单', async t => {
  const s = rig(t);
  s.send = async body => ({ mode: body.mode, sentAt: s.time, delivered: 1, failed: 0, pending: 1, error: '', replied: 1 });
  await s.pull(item('p_a.1'));
  await s.close();
  const draft = (await s.drafted()).signal.reply.draft;
  assert.equal((await s.act({ action: 'signal-reply', mode: 'fixed', windowProof: 'forged' }))[0], 403);
  for (const actor of ['relay', 'phone', 'feishu', 'mcp']) assert.equal((await s.act({ action: 'signal-reply', mode: 'fixed' }, actor))[0], 403, actor);
  const phone = await s.get('relay');
  assert.deepEqual([phone.reply.draft, phone.reply.canSend], [draft, false]);
  assert.equal(s.sent.length, 0);

  const [status, tk] = await s.act({ action: 'signal-reply', mode: 'fixed' });
  assert.equal(status, 200);
  assert.deepEqual(s.sent, [{ problem: 'p_a', mode: 'fixed', text: draft }]);
  assert.deepEqual([tk.signal.reply.delivered, tk.signal.reply.pending, tk.signal.replied], [1, 1, 1]);
  assert.equal(tk.signal.canReply, false, '还在投递时不能重复发');
  assert.equal((await s.act({ action: 'signal-reply', mode: 'fixed' }))[0], 409);
  const sentAt = tk.signal.reply.sentAt;
  await s.pull({ id: 'p_a.7', source: 'shop', at: s.time, refs: 2, people: 3, replied: 1, replyHook: true,
    reply: { mode: 'fixed', sentAt, delivered: 1, failed: 1, pending: 0, error: '回调返回 HTTP 503' } });
  const after = await s.get();
  assert.deepEqual([after.signal.reply.delivered, after.signal.reply.failed, after.signal.reply.pending, after.signal.reply.error],
    [1, 1, 0, '回调返回 HTTP 503']);
  assert.equal(after.signal.reply.draft, draft);
  assert.ok(s.beats.every(b => !/校验丢弃/.test(b.note)), '投递结果项不能被当成格式不对的信号');
});

test('已回复过又判 still：重开并提示复发，再关单起草 followup，只发给回复过的人', async t => {
  const s = rig(t);
  await s.pull(item('p_a.1'));
  for (const change of [{ action: 'update', cwd: path.join(os.tmpdir(), 'repo') },
    { action: 'assign', assignee: { kind: 'executor', who: 'codex' } }, { action: 'move', status: 'todo' }]) {
    assert.equal((await s.act(change))[0], 200, change.action);
  }
  await s.api.onRun(Object.assign(s.jobs[0], { status: 'applied', endedAt: s.time, title: '修复下单接口', commitMsg: '修复下单接口返回值' }));
  const end = Date.now() + 10000;
  let tk;
  while ((tk = await s.get()).signal.watch?.state !== 'watching' && Date.now() < end) await new Promise(r => setImmediate(r));
  assert.equal(tk.signal.watch.state, 'watching');
  // 合入即关单（还在盯守，没经过 gone 验证）：草稿照出，发送旁注明还没验证修好
  assert.equal(tk.status, 'done');
  tk = await s.drafted();
  assert.equal(tk.signal.replyVerified, false);
  assert.match(s.models[0][1], /修复下单接口返回值/);
  assert.equal((await s.act({ action: 'signal-reply', mode: 'fixed' }))[0], 200);
  assert.equal((await s.get()).signal.replied, 2);

  await s.pull({ id: 'v1', at: s.time, source: 'shop', fingerprint: 'shop:order',
    verify: { result: 'still', liveAt: start, until: start + 3 * DAY, round: 1 } });
  tk = await s.get();
  assert.equal(tk.status, 'triage');
  assert.ok(tk.labels.includes('修复未生效'));
  assert.deepEqual([tk.signal.followup, tk.signal.replied], [true, 2], '卡片据此提示「已回复过 2 人，问题复发」');

  s.model = async () => null;
  assert.equal((await s.act({ action: 'assign', assignee: { kind: 'person', who: '值班人' } }))[0], 200);
  await s.close();
  tk = await s.drafted();
  assert.deepEqual([tk.signal.reply.draft, tk.signal.reply.mode, tk.signal.replyCount], [FOLLOWUP, 'followup', 2]);
  assert.match(s.models.at(-1)[1], /复发/);
  assert.equal(tk.signal.followup, undefined);
  assert.equal((await s.act({ action: 'signal-reply', mode: 'followup' }))[0], 200);
  assert.deepEqual(s.sent.at(-1), { problem: 'p_a', mode: 'followup', text: FOLLOWUP });
  assert.equal((await s.get()).signal.followup, undefined, 'followup 送达后不再提示复发');
});

test('待分拣按「影响人数 → 次数」排序，没有 who 的排在后面且人数显示为空', async t => {
  const s = rig(t);
  await s.pull(item('p_a.1', { fingerprint: 'a', title: '甲', people: 5 }), item('p_b.1', { fingerprint: 'b', title: '乙', people: 0, repeat: 9 }),
    item('p_c.1', { fingerprint: 'c', title: '丙', people: 5, repeat: 3 }), item('p_d.1', { fingerprint: 'd', title: '丁', people: 7 }));
  const [code, { list }] = await s.call('tickets?status=triage&sort=people');
  assert.equal(code, 200);
  assert.deepEqual(list.map(x => [x.title, x.signal.people, x.signal.count]), [['丁', 7, 1], ['丙', 5, 3], ['甲', 5, 1], ['乙', null, 9]]);
});

test('重启后接着起草：关单时只记下意图，maintain 接手', async t => {
  const s = rig(t);
  let release;
  const gate = new Promise(r => { release = r; });
  s.model = () => gate;
  await s.pull(item('p_a.1'));
  await s.close();
  const end = Date.now() + 10000;
  while (!s.models.length && Date.now() < end) await new Promise(r => setImmediate(r));
  const pending = await s.get();
  assert.equal(pending.status, 'done');
  assert.ok(Number.isSafeInteger(pending.signal.drafting));
  // 模拟进程退出：旧实例停掉，晚到的模型结果不能落盘
  const later = '下单失败已经修好了，谢谢你的反馈。';
  s.model = async () => ({ text: later });
  await s.restart();
  release({ text: GOOD });
  assert.equal((await s.get()).signal.reply, null);
  await s.api.maintain();
  const tk = await s.drafted();
  assert.deepEqual([tk.signal.reply.draft, tk.signal.reply.draftBy, tk.signal.drafting], [later, 'model', undefined]);
  assert.equal(s.models.length, 2);
});
