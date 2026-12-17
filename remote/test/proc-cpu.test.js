'use strict';
// remote/proc-cpu.js：执行者进程树的累计 CPU 时间（活着在忙 vs 可能卡住）
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { treeCpu, sumTree, parseStat, parseWin, makeWinRows } = require('../proc-cpu.js');

test('进程树求和：只算根和它的子孙，别的进程不算；根不在返回 null；父子成环不死循环', () => {
  const rows = [{ pid: 10, ppid: 1, cpu: 5 }, { pid: 11, ppid: 10, cpu: 7 }, { pid: 12, ppid: 11, cpu: 1 }, { pid: 20, ppid: 1, cpu: 100 }];
  assert.equal(sumTree(rows, 10), 13);
  assert.equal(sumTree(rows, 11), 8);
  assert.equal(sumTree(rows, 99), null);
  assert.equal(sumTree([{ pid: 1, ppid: 2, cpu: 1 }, { pid: 2, ppid: 1, cpu: 2 }], 1), 3);
});

test('Linux /proc/<pid>/stat：进程名带空格和括号也认得出 ppid、utime + stime', () => {
  const stat = '4321 (node (worker) x) S 4000 4321 4321 0 -1 4194560 100 0 0 0 250 30 0 0 20 0 11 0 12345 0 0';
  assert.deepEqual(parseStat(stat), { pid: 4321, ppid: 4000, cpu: 280 });
  assert.equal(parseStat('garbage'), null);
});

test('Windows 列表：一行「pid ppid 时间」，别的行跳过', () => {
  assert.deepEqual(parseWin('12 4 100\r\n\r\nWARNING x\r\n13 12 50\n'), [{ pid: 12, ppid: 4, cpu: 100 }, { pid: 13, ppid: 12, cpu: 50 }]);
});

test('量不到就 null：pid 无效、平台不支持、列进程出错', async () => {
  assert.equal(await treeCpu(0), null);
  assert.equal(await treeCpu(5, { platform: 'darwin' }), null);
  assert.equal(await treeCpu(5, { rows: async () => { throw Error('x'); } }), null);
  assert.equal(await treeCpu(5, { rows: async () => [{ pid: 5, ppid: 1, cpu: 9 }] }), 9);
  if (process.platform === 'linux') assert.ok(Number.isFinite(await treeCpu(process.pid)), '本进程量得到');
  if (process.platform === 'win32') {
    try { assert.ok(Number.isFinite(await treeCpu(process.pid)), '本进程经常驻 PowerShell 量得到'); } finally { require('../platform/ps-host.js').stop(); }
  }
});

test('Windows 列进程走常驻 PowerShell：不单独起；几单 10 秒内共用一份', async () => {
  let t = 0, asked = 0, shots = 0;
  const win = makeWinRows({ now: () => t, host: () => ({ tryRun: (script) => { asked++; assert.match(script, /proc-cpu\.ps1$/); return `5 1 ${asked * 10}\r\n`; } }), oneShot: async () => { shots++; return []; } });
  assert.deepEqual(await win(), [{ pid: 5, ppid: 1, cpu: 10 }]);
  t = 9000; assert.deepEqual(await win(), [{ pid: 5, ppid: 1, cpu: 10 }], '10 秒内共用');
  t = 10_000; assert.deepEqual(await win(), [{ pid: 5, ppid: 1, cpu: 20 }]);
  assert.deepEqual([asked, shots], [2, 0]);
});

test('常驻 PowerShell 用不了才单独起：最多每 2 分钟一次、同一时间只跑一个，没轮到返回 null', async () => {
  let t = 0, shots = 0, release;
  const win = makeWinRows({ now: () => t, host: () => ({ tryRun: () => null }), oneShot: () => { shots++; return new Promise((r) => { release = r; }); } });
  const first = win();
  assert.equal(await win(), null, '上一次还没回来');
  release([{ pid: 5, ppid: 1, cpu: 3 }]);
  assert.deepEqual(await first, [{ pid: 5, ppid: 1, cpu: 3 }]);
  t = 60_000; assert.equal(await win(), null, '不到 2 分钟');
  t = 120_000; const again = win(); release(null); assert.equal(await again, null);
  assert.equal(shots, 2);
});
