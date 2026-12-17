'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const exec = require('node:util').promisify(require('node:child_process').execFile);

test('三个桌面后端均使用私有 Unix socket，VNC 继续使用已有密码', () => {
  const script = fs.readFileSync(path.join(__dirname, '../desktop.sh'), 'utf8');
  assert.match(script, /SOCKET_DIR="\$HOME\/\.config\/vpsc"/);
  assert.match(script, /-m selkies --unix-socket="\$STREAM_SOCKET"/);
  assert.match(script, /--unix-listen="\$NOVNC_SOCKET" --unix-target="\$VNC_SOCKET"/);
  assert.match(script, /-rfbport -1 -rfbunixpath "\$VNC_SOCKET"/);
  assert.match(script, /-rfbauth "\$HOME\/\.vnc\/passwd" -SecurityTypes VncAuth/);
  assert.doesNotMatch(script, /--port="\$STREAM_PORT"|127\.0\.0\.1:\$NOVNC_PORT/);
});

test('旧 websockify 经私有 socket 加载静态网页并转发首个 VNC 帧', { skip: process.platform !== 'linux' }, async (t) => {
  try { await exec('/usr/bin/python3', [path.join(__dirname, 'fixtures/legacy-websockify.py')], { timeout: 20000 }); }
  catch (e) {
    if (e.code === 77 || e.code === 'ENOENT') return t.skip('需要 python3、websockify 和创建 Unix 监听的权限');
    throw e;
  }
});
