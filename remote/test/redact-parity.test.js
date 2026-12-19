'use strict';
// 审计 C3-5：连接串密码、Cookie、带空格 / 横线的手机号。客户端（remote/board.js、local/public/board.js）
// 和节点（remote/flow-private-output.js）用 fixtures/redact-cases.js 这份同源样例，云端 cloud/test/redact.test.js 也用它。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { validateSignal } = require('../board.js');
const { redactStyle, sanitizeError, privateOutput } = require('../flow-private-output.js');
const C = require('./fixtures/redact-cases.js');

const signal = summary => ({ id: 'c35', at: Date.UTC(2026, 11, 18), source: 'risk', kind: 'risk:x', severity: 'warn',
  fingerprint: 'fp', title: '标题', summary, metrics: {}, refs: [], needsRaw: false, audience: 'tech', labels: [] });
const accepts = text => { try { validateSignal(signal(text)); return true; } catch { return false; } };
// 页面脚本整份跑要一堆浏览器全局，这里只取 bdPublicText 这一个函数
const pageSrc = fs.readFileSync(require.resolve('../../local/public/board.js'), 'utf8');
const bdPublicText = vm.runInNewContext(/function bdPublicText\(text\) \{[\s\S]*?\n\}/.exec(pageSrc)[0] + ';bdPublicText');
const HIDDEN = '（含凭据，已隐藏）';

test('正例：连接串密码、Cookie 客户端拒收、页面隐藏，节点打码后不留原文', () => {
  assert.ok(accepts('正常摘要'), '样板信号本身要能收');
  for (const { text, secret } of [...C.URL_SECRETS, ...C.COOKIE_SECRETS]) {
    assert.ok(!accepts(text), '客户端该拒收：' + text);
    assert.equal(bdPublicText(text), HIDDEN, text);
    assert.ok(privateOutput(text), text);
    const style = redactStyle(text);
    assert.ok(!style.includes(secret), text + ' → ' + style);
    const err = sanitizeError('Error: 连不上\n' + text);
    assert.ok(!err.includes(secret), text + ' → ' + err);
  }
  // 连接串只遮 user:pass，协议和主机留着方便排查
  assert.equal(redactStyle('postgres://app:hunter2pass@10.0.0.5:5432/prod'), 'postgres://[已打码]@10.0.0.5:5432/prod');
  assert.equal(redactStyle('Cookie: a=1; sid=xyz; theme=dark'), '[已打码]');
});

test('正例：带空格 / 横线 / +86 的手机号客户端拒收', () => {
  for (const { text } of C.PHONES) assert.ok(!accepts(text), text);
});

test('反例：正常链接、订单号、日期、UUID、号段外数字都不误伤', () => {
  for (const s of C.KEEP) {
    assert.ok(accepts(s), '客户端不该拒收：' + s);
    assert.equal(bdPublicText(s), s);
    assert.equal(redactStyle(s), s);
    assert.ok(!privateOutput(s), s);
  }
  // 带端口 + 参数里有邮箱：只遮邮箱，端口和路径不被吃掉
  assert.equal(redactStyle(C.PORT_EMAIL), 'https://example.com:8080/api?u=[已打码]');
  assert.equal(bdPublicText(C.PORT_EMAIL), C.PORT_EMAIL);
});

test('私钥整块遮（不只首行）且保留换行；打码后为空返回空串', () => {
  const pem = '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAsecretbody\nAAAA\n-----END RSA PRIVATE KEY-----';
  const out = redactStyle('前\n' + pem + '\n后');
  assert.equal(out, '前\n[已打码]\n\n\n\n后');
  assert.ok(!out.includes('secretbody'));
  assert.ok(!redactStyle(pem.split('\n').slice(0, 2).join('\n')).includes('secretbody'), '没有 END 也遮到结尾');
  assert.equal(sanitizeError(pem), '');
  assert.equal(sanitizeError('{"error":{"message":"x","token":"abc"}}'), '');
});

test('源码约束：两处回退原文已去掉', () => {
  const flow = fs.readFileSync(require.resolve('../flow.js'), 'utf8');
  const line = /const line = .*sanitizeError\(err\).*/.exec(flow)[0];
  assert.ok(!/String\(err\)\.split/.test(line), line);
  const fh = fs.readFileSync(require.resolve('../free-health.js'), 'utf8');
  assert.match(fh, /const s = sanitizeError\(raw\);/);
});

test('性能：4000 字病态输入单次打码不超过 50ms', () => {
  // 信号摘要上限 2000 字，超长的直接拒，所以客户端只测 2000 字以内这截
  const fns = { validateSignal: s => accepts(s.slice(0, 2000)), bdPublicText, redactStyle, sanitizeError, privateOutput };
  for (const [name, fn] of Object.entries(fns)) {
    fn('预热 ' + C.PATHOLOGICAL[0]);
    for (const s of C.PATHOLOGICAL) {
      // 取三次里最快的一次：并发跑全量测试时偶尔被调度抢走，平方级回溯则三次都慢
      let ms = Infinity;
      for (let k = 0; k < 3 && ms >= 50; k++) {
        const t0 = process.hrtime.bigint();
        fn(s);
        ms = Math.min(ms, Number(process.hrtime.bigint() - t0) / 1e6);
      }
      assert.ok(ms < 50, `${name} 处理 ${JSON.stringify(s.slice(0, 12))}… 用了 ${ms.toFixed(1)}ms`);
    }
  }
});
