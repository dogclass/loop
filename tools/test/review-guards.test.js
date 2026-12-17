'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { LINE_RULES } = require('../guard.js');

// 每行放回原来的写法时要能被拦下，相邻的正确用法仍应通过。
const examples = [
  ['whole-usage-query', 'remote/gateway.js', "usageText(file).split('\\n')", 'for (const part of usageBlocks(file)) {}'],
  ['whole-log-read', 'cloud/store.js', "fs.readFileSync(file, 'utf8')", 'fs.readSync(fd, buf)'],
  ['whole-log-read', 'remote/flow-ledger.js', 'await fs.promises.readFile(path.join(DIR, f))', 'logLines(path.join(DIR, f))'],
  ['whole-log-read', 'remote/flow-usage.js', 'fsp.readFile(FILE)', 'fs.readFileSync(STATE)'],
  ['private-console-config', 'local/server.js', "const tmp = CONFIG_FILE + '.tmp'", 'platform.privateWrite(CONFIG_FILE, json)'],
  ['auth-before-body', 'cloud/server.js', 'const who = anyAuth(req), b = await readJson(req)', 'const b = await readJson(req), who = anyAuth(req)'],
  ['bounded-cloud-json', 'remote/cloud-account.js', 'await r.json()', 'await readResponseJson(r, limit)'],
  ['bounded-cloud-json', 'remote/board.js', 'await r.text()', 'await readResponseJson(r, limit)'],
  ['bounded-cloud-json', 'local/update.js', 'await r.arrayBuffer()', 'await readResponseJson(r, limit)'],
  ['config-stdin-echo', 'cloud/conf.js', 'console.log(key, raw)', 'console.log(key)'],
  ['permission-request-timeout', 'remote/code-driver.js', 'srv.headersTimeout = 0', 'srv.requestTimeout = 10000'],
  ['unchecked-log-write', 'cloud/store.js', 'fs.writeSync(fd, buf)', 'const n = fs.writeSync(fd, buf)'],
  ['route-source', 'local/server.js', 'ps(`-Ip ${cfg.host}`)', "['-Ip', cfg.host]"],
  ['weak-health', 'tools/deploy.js', '[ "$code" != 000 ]', 'if (r.status !== 200) return error'],
  ['chunk-decoding', 'remote/code-driver.js', "buf += d.toString('utf8')", 'buf += decoder.write(d)'],
  ['chunk-decoding', 'remote/code-driver.js', 'text = (text + d.toString()).slice(-4000)', 'text = (text + decoder.write(d)).slice(-4000)'],
  ['webhook-success', 'cloud/notify.js', 'const j = await r.json().catch(() => ({}))', 'const j = await r.json().catch(() => null)'],
  ['webhook-success', 'remote/push.js', 'const code = j.code ?? j.errcode ?? 0', 'const code = j.code ?? j.errcode'],
  ['unchecked-flow-config', 'remote/flow.js', 'const save = () => { writeJson(TPL_FILE, rows); }', 'if (!writeJson(file, rows)) throw Error()'],
  ['unchecked-flow-config', 'remote/flow-pipe.js', 'writeJson(f, v, 1)', 'if (!writeJson(f, next, 1)) retry()'],
  ['unchecked-flow-config', 'remote/flow-usage.js', 'writeJson(STATE, state)', 'return writeJson(STATE, state)'],
];
test('12-11 守卫识别旧写法和扫描范围，保留正常写法', () => {
  for (const [id, file, old, good] of examples) {
    const rule = LINE_RULES.find(r => r.id === id);
    assert.ok(rule?.files(file), id + ' 应扫描 ' + file);
    if (file.startsWith('cloud/')) assert.ok(rule.deep, id);
    assert.equal(rule.test(old), true, id + ' 漏掉 ' + old);
    assert.equal(rule.test(good), false, id + ' 误拦 ' + good);
  }
});
