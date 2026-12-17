'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { spawnSync } = require('child_process');
const { randomUUID } = require('crypto');
const ai = require('../ai.js');
const read = file => fs.readFileSync(path.join(__dirname, '../..', file), 'utf8');

test('加号登录发给 ttyd 的参数带槽位；查看额度仍进交互终端', async () => {
  const ui = read('local/public/ai.js'), app = read('local/public/app.js');
  const ctx = vm.createContext({ shortId: () => 'abc', openTerm: x => x, openAgent: kind => kind, toast() {} });
  vm.runInContext(ui.slice(ui.indexOf('async function aiLogin('), ui.indexOf('// ---- 用量统计')) +
    app.slice(app.indexOf('function termArgs('), app.indexOf('function ttydUrl(')), ctx);
  const args = await vm.runInContext("aiLogin('agy','work').then(termArgs)", ctx);
  assert.deepEqual(Array.from(args), ['agy-login', 'ag-abc', 'work']);
  assert.equal(await ctx.aiAgyUsage('work'), 'agy');
});

test('反重力登录终端等凭据写完才结束进程，提前退出不清理', t => {
  if (process.platform === 'win32') {
    // 本机版没有 tmux，登录留在原有的官方窗口。
    const { enabled } = require('../features.js');
    assert.ok(!enabled('loop').term);
    assert.match(read('remote/ai.js'), /loginConsole\(tool, dir/);
    return;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-login-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'bin'), home = path.join(dir, '.agy-homes/work');
  fs.mkdirSync(bin); fs.mkdirSync(home, { recursive: true });
  const fake = (name, script) => fs.writeFileSync(path.join(bin, name), '#!/bin/bash\n' + script, { mode: 0o700 });
  fake('bash', 'if [[ "$1" == -l ]]; then exit 0; fi; exec /bin/bash "$@"');
  fake('stty', 'if [[ "$1" == -g ]]; then echo tty-state; else echo "恢复 $1" >> "$TRACE"; fi');
  fake('tmux', 'exec /bin/bash -c "${!#}"');
  fake('sleep', 'echo "$1" >> "$TRACE"; exec /bin/sleep 0.08');
  fake('node', '[[ "$1" == */account-reap.js ]] && echo "reap $2 $3" >> "$TRACE"');
  fake('agy', `echo "$HOME" >> "$TRACE"
read -r answer
[[ "$answer" == '测试授权' ]] || exit 9
d="$HOME/.gemini/antigravity-cli"; mkdir -p "$d"
f="$d/antigravity-oauth-token"
[[ "$SCENARIO" == stale ]] && exit 0
echo '{}' > "$f"
[[ "$SCENARIO" == quit ]] && exit 0
/bin/sleep 0.2
printf '{"token":{"%s":"%s"}}' "$FIELD" "$MARKER" > "$f"
trap 'echo TERM >> "$TRACE"; [[ "$SCENARIO" == normal ]] && exit 0' TERM
while true; do /bin/sleep 0.01; done`);
  const marker = randomUUID();
  for (const [scenario, field] of [['normal', 'access_token'], ['stubborn', 'refresh_token'], ['stale', ''], ['quit', '']]) {
    const trace = path.join(dir, scenario);
    const r = spawnSync('/bin/bash', [path.join(__dirname, '../term.sh'), 'agy-login', 'ag-test', 'work'], {
      env: { ...process.env, HOME: dir, MARKER: marker, FIELD: field, SCENARIO: scenario, TRACE: trace, BASH_ENV: '' },
      input: '测试授权\n\n', timeout: 10000, encoding: 'utf8',
    });
    assert.equal(r.status, 0, scenario + ': ' + (fs.existsSync(trace) ? fs.readFileSync(trace, 'utf8') : '没有启动'));
    assert.ok(!(r.stdout + r.stderr).includes(marker));
    const events = fs.readFileSync(trace, 'utf8');
    assert.ok(events.includes(home));
    assert.match(events, /恢复 tty-state/);
    if (scenario === 'quit' || scenario === 'stale') {
      assert.match(r.stdout, /没有登录成功，重新点“登录”再试/);
      assert.doesNotMatch(events, /reap|TERM/);
    } else {
      assert.match(r.stdout, /登录完成，账号已就绪。这个终端可以关掉了/);
      assert.match(events, /2\n(?:2\n)*3\n/);
      assert.ok(events.indexOf('TERM') >= 0 && events.indexOf('TERM') < events.indexOf('reap agy work'));
      if (scenario === 'stubborn') assert.equal(events.match(/^3$/gm).length, 2);
    }
  }
});

test('VPS 登录收尾接口对反重力主目录返回 skipped', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-default-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const api = ai({ HOME: dir, CONF_DIR: dir, NAME_RE: /^[\w-]+$/ });
  const [status, r] = await api.handle('/ai/account-reap', 'POST', null, async () => ({ tool: 'agy', slot: 'default' }));
  assert.equal(status, 200); assert.match(r.skipped, /主目录/);
});
