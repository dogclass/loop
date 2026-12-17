'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const makePush = require('../push.js');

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
