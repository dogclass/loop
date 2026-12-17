'use strict';
// 窗口打开读能力清单时顺手预热各家额度（不等结果、一分钟最多一次）：
// 12-15 实测进程里还没有额度读数时，第一次发消息要当场等反重力两个号的查询 9–12 秒。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const createCodeSession = require('../code-session.js');
const { executorIds } = require('../executor-caps.js');

test('读能力清单时预热各家额度：不等预热结果，一分钟内再读不重复预热', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-caps-warm-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const warmed = [];
  const cs = createCodeSession({
    HOME: path.join(root, 'home'), CONF_DIR: path.join(root, 'conf'),
    cliCaps: { claude: { supportsAuto: true, supportsPromptTool: true }, agy: {}, codex: {} },
    // 预热永远不返回也不能拖住能力清单
    accounts: { warm: (j) => { warmed.push(j.executor); return new Promise(() => {}); } },
  });
  t.after(() => cs.close());
  const get = () => cs.handle('/flow/code/caps', 'GET', new URLSearchParams(), async () => ({}), 'console');
  const [code] = await get();
  assert.equal(code, 200);
  assert.deepEqual(warmed, [...executorIds]);
  await get();
  assert.equal(warmed.length, executorIds.length, '一分钟内不重复预热');
});
