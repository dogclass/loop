'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { parse } = require('../vpsc-notify.js');

const SCRIPT = path.join(__dirname, '..', 'vpsc-notify.js');

function run(home, args) {
  return new Promise((resolve) => {
    execFile(process.execPath, [SCRIPT, ...args], { windowsHide: true, cwd: home, env: { ...process.env, HOME: home, USERPROFILE: home } },
      (err, stdout) => resolve({ code: err ? err.code : 0, stdout }));
  });
}
const events = (home) => {
  const f = path.join(home, '.config', 'vpsc', 'events.jsonl');
  return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
};

test('parse 区分普通 / 出错，合并空白并截断标题和正文', () => {
  assert.deepEqual(parse(['渲染完成', '第一行\n第二行', '  尾巴  '], { cwd: '/w', now: 1 }),
    { rec: { t: 1, ev: 'Notify', level: 'ok', title: '渲染完成', msg: '第一行 第二行 尾巴', cwd: '/w' } });
  const r = parse(['--err', 't'.repeat(100), 'm'.repeat(500)], { cwd: 'c'.repeat(300) }).rec;
  assert.equal(r.level, 'err');
  assert.equal(r.title.length, 60);
  assert.equal(r.msg.length, 300);
  assert.equal(r.cwd.length, 200);
  // 只有 --err 放在第一个才算级别，后面的原样当正文
  assert.equal(parse(['标题', '--err']).rec.msg, '--err');
});

test('parse 没给标题返回用法退出码 2，要帮助返回 0', () => {
  assert.deepEqual(parse([]), { usage: 2 });
  assert.deepEqual(parse(['--err']), { usage: 2 });
  assert.deepEqual(parse(['-h']), { usage: 0 });
  assert.deepEqual(parse(['--err', '--help']), { usage: 0 });
});

test('命令把提醒追加到家目录的 events.jsonl；没给标题时打印用法、不写文件', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-notify-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const bad = await run(home, []);
  assert.equal(bad.code, 2);
  assert.match(bad.stdout, /用法/);
  assert.deepEqual(events(home), []);
  assert.equal((await run(home, ['渲染完成', 'a.mp4'])).code, 0);
  assert.equal((await run(home, ['--err', '渲染失败', '退出码', '1'])).code, 0);
  const list = events(home);
  assert.deepEqual(list.map((e) => [e.ev, e.level, e.title, e.msg]), [['Notify', 'ok', '渲染完成', 'a.mp4'], ['Notify', 'err', '渲染失败', '退出码 1']]);
  assert.ok([home, fs.realpathSync(home), fs.realpathSync.native(home)].includes(list[0].cwd), list[0].cwd);
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(home, '.config', 'vpsc', 'events.jsonl')).mode & 0o777, 0o600);
});
