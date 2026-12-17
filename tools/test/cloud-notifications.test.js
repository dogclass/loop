'use strict';
if (!require('./need-cloud.js')(__filename)) return; // 要用 cloud/：开源导出版没有云端时整份跳过
const test = require('node:test');
const assert = require('node:assert/strict');
const { createNotify, initial, reduce } = require('../../cloud/notify');

const admin = { id: 'u' };
const url = 'https://open.feishu.cn/open-apis/bot/v2/hook/abcdefgh-';
const ok = { ok: true, status: 200, json: async () => ({ code: 0 }) };
const bad = { ok: false, status: 503, json: async () => ({ code: 1 }) };
const later = () => new Promise(resolve => setImmediate(resolve));

function fixture() {
  const ctx = { time: 1, sent: [], result: ok, deleted: false };
  let state = initial();
  ctx.notify = createNotify({
    store: {
      state: () => state,
      append(e) {
        if (ctx.breakWrite) throw Error('disk');
        state = reduce(structuredClone(state), e);
      },
      compact() {},
    },
    secret: 'fixture', spaces: { roleIn: () => 'owner', get: () => !ctx.deleted },
    log() {}, now: () => ctx.time,
    fetchImpl(hook, opts) {
      ctx.sent.push({ hook, text: JSON.parse(opts.body).content.text });
      return ctx.result;
    },
  });
  ctx.set = (space, suffix) => ctx.notify.set(admin, space, { webhook: url + suffix });
  ctx.set('a', 'old');
  return ctx;
}

test('换群只丢弃该空间的待发摘要，另一个空间和保存失败时的原配置都不受影响', async () => {
  const c = fixture();
  c.set('b', 'other');
  for (const sp of ['a', 'b']) {
    c.notify.push(sp, 'urgent', '首条');
    c.notify.push(sp, 'urgent', '待发' + sp);
  }
  c.set('a', 'new');
  c.breakWrite = true;
  assert.throws(() => c.set('b', 'unused'), /disk/);
  c.notify.push('a', 'urgent', '换群后的第一条');
  c.time += 3600e3;
  c.notify.flush();
  await later();
  assert.deepEqual(c.sent.map(x => x.hook), ['old', 'other', 'new', 'other'].map(s => url + s));
  assert.match(c.sent[2].text, /换群后的第一条/);
  assert.match(c.sent[3].text, /待发b/);
  assert.doesNotMatch(JSON.stringify(c.sent), /待发a/);
});

test('旧群迟来的失败和成功均不能改变新群的停推状态', async () => {
  const c = fixture();
  let reply;
  c.result = new Promise(resolve => { reply = resolve; });
  const pending = [1, 2, 3].map(() => c.notify.test(admin, 'a').catch(e => e.message));
  c.set('a', 'next');
  reply(bad);
  assert.ok((await Promise.all(pending)).every(msg => /已变更/.test(msg)));
  assert.equal(c.notify.view('a').failing, null);
  c.result = new Promise(resolve => { reply = resolve; });
  const late = c.notify.test(admin, 'a');
  c.notify.clear(admin, 'a');
  c.set('a', 'next');
  c.result = bad;
  for (let i = 0; i < 3; i++) await assert.rejects(c.notify.test(admin, 'a'), /没推出去/);
  reply(ok);
  await assert.rejects(late, /已变更/);
  assert.ok(c.notify.view('a').failing);
});

test('无回执、旧式错误码、相互矛盾的回执都算投递失败，只有明确成功才恢复', async () => {
  const c = fixture();
  for (const body of ['', '{}', '{"StatusCode":1}', '{"code":0,"StatusCode":1}', 'null', '{"code":"0"}']) {
    c.result = new Response(body);
    await assert.rejects(c.notify.test(admin, 'a'), /没推出去/);
  }
  assert.ok(c.notify.view('a').failing);
  c.result = new Response('{"StatusCode":0}');
  assert.equal((await c.notify.test(admin, 'a')).failing, null);
  const logs = [];
  const alert = require('../../cloud/alert').createAlert({ webhook: url }, {
    fetchImpl: async (_, opts) => { assert.equal(opts.redirect, 'error'); return new Response('<html>错误页</html>'); },
    log: (...args) => logs.push(args),
  });
  await alert('备份异常');
  assert.match(logs.at(-1).join(' '), /提醒没推出去 HTTP 200 没有有效的飞书回执/);
});

test('摘要只提取前五个标题，仍然统计这一小时的全部待发项', async () => {
  const c = fixture();
  c.notify.push('a', 'urgent', '首条');
  let titles = 0;
  for (let i = 1; i <= 1000; i++) c.notify.push('a', 'urgent', { toString() { titles++; return '标题' + i; } });
  assert.equal(titles, 5);
  c.time += 3600e3;
  c.notify.flush();
  await later();
  assert.equal(c.sent.length, 2);
  assert.match(c.sent[1].text, /还有 1000 条紧急新问题[\s\S]*标题5\n…还有 995 条/);
});
