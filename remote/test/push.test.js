'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const makePush = require('../push.js');
const makeNotify = require('../notify.js');
const { partialWrite } = require('./fixtures/partial-write.js');

test('通知钩子改写失败保留用户设置，成功保留排版、结尾换行和用户钩子', async t => {
  // 钩子按 realpath 写文件；Windows 临时目录可能是 8.3 短名，先取真实路径，拦截才能对上
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'notify-hooks-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const notify = makeNotify({ HOME: dir, CONF_DIR: dir, listSlotNames: async () => ['default'], slotPaths: () => ({ dir }) });
  const file = path.join(dir, 'settings.json');
  const user = { language: '中文', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'user-hook' }] }] } };
  fs.writeFileSync(file, JSON.stringify(user));
  await partialWrite(t, file, () => assert.rejects(notify.setup(true), /钩子设置保存失败/));
  assert.equal((await notify.setup(true)).slots[0].changed, true);
  assert.equal((await notify.status()).all, true);
  assert.equal((await notify.setup(true)).slots[0].changed, false);
  await notify.setup(false);
  assert.equal(fs.readFileSync(file, 'utf8'), JSON.stringify(user, null, 2) + '\n');
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test('通知事件裁剪失败仍返回本轮事件，下次读取才换成最近 200 行', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'notify-events-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { events } = makeNotify({ HOME: dir, CONF_DIR: dir });
  const file = path.join(dir, 'events.jsonl');
  const lines = Array.from({ length: 210 }, (_, t) => JSON.stringify({ t, msg: '消息'.repeat(650) }) + '\n');
  fs.writeFileSync(file, lines.join(''));
  await partialWrite(t, file, async () => {
    assert.deepEqual((await events(207)).list.map(e => e.t), [208, 209]);
  });
  assert.equal((await events(-1, true)).list.length, 210);
  assert.equal((await events(-1)).list.length, 50);
  assert.equal(fs.readFileSync(file, 'utf8'), lines.slice(-200).join(''));
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test('手机提醒写入失败返回错误，配置原样保留，重试能完整覆盖', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'push-save-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  t.mock.method(global, 'setInterval', () => ({ unref() {} }));
  const file = path.join(dir, 'push.json');
  fs.writeFileSync(file, '{"on":false}');
  const push = makePush({ CONF_DIR: dir });
  const save = () => push.handle('', 'POST', {}, async () => ({ action: 'set', kinds: { Stop: true } }));
  await partialWrite(t, file, async () => {
    const [status, body] = await save();
    assert.equal(status, 400);
    assert.match(body.error, /手机提醒设置保存失败/);
  });
  assert.equal((await save())[0], 200);
  assert.equal(JSON.parse(fs.readFileSync(file)).kinds.Stop, true);
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test('旧 Chat 事件即使带有完整回复，同批群提醒也只发送状态', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'push-private-'));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  let tick, sent;
  t.mock.method(global, 'setInterval', fn => { tick = fn; return { unref() {} }; });
  t.mock.method(global, 'fetch', async (_, opts) => { sent = JSON.parse(opts.body).content.text; return new Response('{"code":0}'); });
  const list = [{ t: 2, ev: 'Chat', cwd: '/home/private', slot: 'work', msg: '旧标题 · 私人回复' },
    { t: 3, ev: 'Notify', title: '渲染', msg: '完成' }];
  const push = makePush({ CONF_DIR: dir, events: async since => since > 3 ? { now: 1 } : { list } });
  const [code] = await push.handle('', 'POST', {}, () => ({
    action: 'set', on: true, url: 'https://open.feishu.cn/open-apis/bot/v2/hook/test1234',
  }));
  assert.equal(code, 200);
  await tick();
  await tick();
  assert.match(sent, /主控 Claude 回复.*控制台/);
  assert.match(sent, /渲染：完成/);
  assert.doesNotMatch(sent, /旧标题|私人回复|private|work/);
});

test('手机提醒按机器人协议核对成功码，拒绝跳转和无效回执，在状态中显示失败', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'push-check-'));
  const real = global.fetch;
  t.after(() => { global.fetch = real; fs.rmSync(dir, { force: true, recursive: true }); });
  const push = makePush({ CONF_DIR: dir });
  const post = b => push.handle('', 'POST', {}, async () => b);
  let result, opts;
  global.fetch = async (_, o) => { opts = o; return result; };
  async function check(body, expected, status = 200) {
    result = new Response(body, { status });
    const [code] = await post({ action: 'test' });
    assert.equal(opts.redirect, 'error');
    assert.equal(code, expected ? 200 : 400);
    const last = (await push.handle('', 'GET'))[1].last;
    assert.equal(last.ok, expected);
    if (!expected) assert.match(last.err, /HTTP/);
  }
  assert.equal((await post({ action: 'set', url: 'https://open.feishu.cn/open-apis/bot/v2/hook/abcdefghij' }))[0], 200);
  for (const value of ['', 'null', '{}', '{"code":false}', '{"code":0,"StatusCode":3}', '{"errcode":0}']) await check(value, false);
  await check('{"code":0}', false, 503);
  await check('{"StatusCode":0}', true);
  await check('{"code":0}', true);
  assert.equal((await post({ action: 'set', url: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=abcfeishu' }))[0], 200);
  await check('{"code":0}', false);
  await check('{"errcode":0}', true);
  assert.equal(JSON.parse(opts.body).msgtype, 'text');
});
