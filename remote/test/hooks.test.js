'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const hookSet = require('../hooks.js');

// 两个账号槽位：default 有用户自己的钩子，b 还没有 settings.json
function fixture(t, script = '/home/u/vps-console/notify-hook.js') {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-hooks-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dirs = { default: path.join(home, '.claude'), b: path.join(home, '.claude-b') };
  fs.mkdirSync(dirs.default);
  const user = { model: 'opus', hooks: { Stop: [{ matcher: '', hooks: [{ type: 'command', command: 'say done' }] }] } };
  fs.writeFileSync(path.join(dirs.default, 'settings.json'), JSON.stringify(user));
  const h = hookSet({ script, evs: ['Stop', 'Notification'], timeout: 7,
    listSlotNames: async () => Object.keys(dirs), slotPaths: (s) => ({ dir: dirs[s] }) });
  const read = (s) => JSON.parse(fs.readFileSync(path.join(dirs[s], 'settings.json'), 'utf8'));
  return { home, dirs, h, read, user };
}
const ours = (j, ev) => (j.hooks?.[ev] || []).flatMap((g) => g.hooks).filter((x) => x.command.includes('notify-hook.js'));

test('打开：每个账号每个事件加一条我们的钩子，用户自己的钩子和其它设置原样保留', async (t) => {
  const { h, read, dirs } = fixture(t);
  assert.deepEqual(await h.status(), { slots: [{ slot: 'default', on: false }, { slot: 'b', on: false }], all: false });
  const r = await h.setup(true);
  assert.deepEqual(r, { ok: true, on: true, slots: [{ slot: 'default', changed: true }, { slot: 'b', changed: true }] });
  const d = read('default');
  assert.equal(d.model, 'opus');
  assert.deepEqual(d.hooks.Stop[0], { matcher: '', hooks: [{ type: 'command', command: 'say done' }] });
  for (const s of ['default', 'b']) for (const ev of ['Stop', 'Notification']) {
    const mine = ours(read(s), ev);
    assert.equal(mine.length, 1, `${s} ${ev}`);
    assert.equal(mine[0].timeout, 7);
    assert.equal(mine[0].command, `'${process.execPath}' '/home/u/vps-console/notify-hook.js' ${ev}`);
  }
  assert.ok(fs.existsSync(path.join(dirs.b, 'settings.json')), '没有的 settings.json 会新建');
  assert.equal((await h.status()).all, true);
  // 再开一次不重复加、文件不动
  assert.deepEqual((await h.setup(true)).slots.map((x) => x.changed), [false, false]);
  assert.equal(ours(read('default'), 'Stop').length, 1);
});

test('关掉只去掉带脚本名的那几条；空下来的事件和 hooks 键一并删掉', async (t) => {
  const { h, read, user } = fixture(t);
  await h.setup(true);
  const r = await h.setup(false);
  assert.deepEqual(r.slots.map((x) => x.changed), [true, true]);
  assert.deepEqual(read('default'), user);
  assert.deepEqual(read('b'), {});
  assert.equal((await h.status()).all, false);
  assert.deepEqual((await h.setup(false)).slots.map((x) => x.changed), [false, false]);
});

test('旧的钩子命令（node 路径变了）算没开，重新打开时替换而不是追加', async (t) => {
  const { h, read, dirs } = fixture(t);
  const stale = { hooks: { Stop: [{ hooks: [{ type: 'command', command: "'/old/node' '/home/u/vps-console/notify-hook.js' Stop", timeout: 5 }] }] } };
  fs.mkdirSync(dirs.b);
  fs.writeFileSync(path.join(dirs.b, 'settings.json'), JSON.stringify(stale));
  assert.deepEqual((await h.status()).slots[1], { slot: 'b', on: false });
  await h.setup(true);
  const stop = ours(read('b'), 'Stop');
  assert.equal(stop.length, 1);
  assert.ok(stop[0].command.startsWith(`'${process.execPath}'`));
});

test('settings.json 不是合法 JSON 时报错且不改动；hooks 字段格式怪也能处理', async (t) => {
  const { h, dirs } = fixture(t);
  fs.mkdirSync(dirs.b);
  fs.writeFileSync(path.join(dirs.b, 'settings.json'), '{ 坏的');
  await assert.rejects(h.setup(true), /不是合法 JSON，没有改动/);
  assert.equal(fs.readFileSync(path.join(dirs.b, 'settings.json'), 'utf8'), '{ 坏的');
  // 坏文件的账号 status 当作没开，不抛错
  assert.deepEqual((await h.status()).slots[1], { slot: 'b', on: false });

  fs.writeFileSync(path.join(dirs.b, 'settings.json'), JSON.stringify({ hooks: { Stop: 'x', Other: [{ hooks: null }] } }));
  await h.setup(true);
  const j = JSON.parse(fs.readFileSync(path.join(dirs.b, 'settings.json'), 'utf8'));
  assert.equal(ours(j, 'Stop').length, 1, '非数组的事件值被换成数组');
  assert.equal(j.hooks.Other, undefined, '空组被清掉');
});

test('脚本路径里的单引号按 shell 规则转义', async (t) => {
  const { h, read } = fixture(t, "/home/it's/notify-hook.js");
  await h.setup(true);
  assert.equal(ours(read('b'), 'Stop')[0].command, `'${process.execPath}' '/home/it'\\''s/notify-hook.js' Stop`);
  assert.equal((await h.status()).all, true);
});
