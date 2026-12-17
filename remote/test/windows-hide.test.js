'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { spawnsWithoutHide } = require('../../tools/guard.js');

test('守卫：起子进程没写 windowsHide 的调用要报出行号', () => {
  const bad = [
    "execFileSync(gitBinary(), ['rev-parse'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] })",
    "spawn('git', ['status'])",
    "cp.spawn(bin, args, { cwd })",
    "await exec(bin, [...flags, 'status'], opts)",
    "execFile('git', ['log'], {\n  cwd,\n}, done)",
  ];
  for (const s of bad) assert.deepEqual(spawnsWithoutHide(s), [1], s);
  assert.deepEqual(spawnsWithoutHide('a\nb\n' + bad[0]), [3], '报对行号');
  const good = [
    "spawn('git', ['status'], { windowsHide: true })",
    "await exec(bin, args, { ...opts, windowsHide: true })",
    "execFile('git', ['log'], {\n  windowsHide: true, cwd,\n}, done)",
    "spawn('explorer.exe', [dir], { detached: true }).unref(); // guard:ok 图形程序",
    "const m = /x/.exec(text); child.exec('y'); function exec(a) { return a; }",
  ];
  for (const s of good) assert.deepEqual(spawnsWithoutHide(s), [], s);
});
