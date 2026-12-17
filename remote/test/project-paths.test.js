'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { workRoot } = require('../workbench.js');
const ops = require('../ops.js');

test('工作台按真实家目录选根，聊天附件和索引均限制在项目内', { skip: process.platform !== 'linux' }, async (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-chat-path-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const home = path.join(tmp, 'home'), root = path.join(home, 'work');
  const chats = path.join(root, 'project/.chats'), outside = path.join(tmp, 'home-old/.chats');
  for (const dir of [chats, outside, path.join(root, 'other')]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(chats, 'ok.md'), 'chat');
  fs.writeFileSync(path.join(outside, 'hidden.md'), 'outside');
  fs.symlinkSync(outside, path.join(home, 'alias'));
  fs.symlinkSync(root, path.join(home, 'work-alias'));
  await assert.rejects(workRoot(home, path.join(home, 'alias')), /超出/);
  assert.equal(await workRoot(home, path.join(home, 'work-alias')), root);
  await assert.rejects(workRoot(home, path.join(chats, 'ok.md')), /不是目录/);

  fs.symlinkSync(outside, path.join(root, 'other/.chats'));
  fs.symlinkSync(path.join(outside, 'hidden.md'), path.join(chats, 'link.md'));
  const handle = ops({ HOME: home, wb: { status: async () => ({ root }) } });
  const read = (p) => {
    let body;
    return handle('/chats/file', 'GET', new URLSearchParams({ p }), null, null, {
      writeHead: (n) => assert.equal(n, 200), end: (b) => { body = b.toString(); },
    }).then(() => body);
  };
  assert.equal(await read('project/.chats/ok.md'), 'chat');
  for (const p of ['other/.chats/hidden.md', 'project/.chats/link.md', '../../home-old/.chats/hidden.md']) {
    await assert.rejects(read(p), /超出|bad path|链接/);
  }
  let index;
  await handle('/chats/index', 'GET', new URLSearchParams(), null, (_, code, data) => { index = data; });
  assert.deepEqual(index.files.map((f) => f.p), ['project/.chats/ok.md']);
});
