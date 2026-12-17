'use strict';
// Windows 系统通知（local/win-toast.js）：标题正文只走环境变量、截短；不是 Windows 直接 false；失败交出第一行错误
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { winToast, TOAST_PS } = require('../../local/win-toast.js');

function fakeRun(code, errText = '') {
  const calls = [];
  const run = (exe, args, opts) => {
    calls.push({ exe, args, opts });
    const p = new EventEmitter(); p.stderr = new EventEmitter(); p.kill = () => {};
    setImmediate(() => { if (errText) p.stderr.emit('data', errText); p.emit('exit', code); });
    return p;
  };
  return { run, calls };
}

test('不是 Windows 直接返回 false，不起进程', async () => {
  const f = fakeRun(0);
  assert.equal(await winToast('t', 'b', undefined, { platform: 'linux', run: f.run }), false);
  assert.equal(f.calls.length, 0);
});

test('标题正文走环境变量并截短，不拼进命令；成功 true，失败交出第一行错误', async () => {
  const f = fakeRun(0);
  const long = 'x"; Remove-Item C:\\ -Recurse; "'.repeat(20);
  assert.equal(await winToast(long, long, undefined, { platform: 'win32', run: f.run }), true);
  const { args, opts } = f.calls[0];
  assert.equal(args.at(-1), TOAST_PS);
  assert.ok(!args.join(' ').includes('Remove-Item'));
  assert.equal(opts.env.VPSC_T.length, 100); assert.equal(opts.env.VPSC_B.length, 300);
  assert.equal(opts.windowsHide, true);
  const bad = fakeRun(1, '找不到类型\n第二行');
  const errs = [];
  assert.equal(await winToast('t', 'b', (w) => errs.push(w), { platform: 'win32', run: bad.run }), false);
  assert.deepEqual(errs, ['找不到类型']);
});
