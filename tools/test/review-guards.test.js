'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { LINE_RULES, askHtmlUnescaped } = require('../guard.js');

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

test('12-19 守卫 ask-html：html 正文里没转义的 ${…} 报出行号，text 正文和转义过的放行', () => {
  const bad = [
    "ask('恢复？', { html: `它因为 ${row.quarantine.advisory} 被自动停用过。`, ok: '恢复' })",
    "await ask(t, { ok: '好', html: `<b>${esc(a)}</b>${b}` })",
    "ask('x', { html: list.map((n) => `<code>${n.file}</code>`).join('<br>') })",
    "ask('x', { html: `${acc > 1 ? `（${acc} 个）` : ''}` })",
    "ask('x', {\n  fields: [],\n  html: `<b>${name}</b>`,\n})",
  ];
  for (const s of bad) assert.deepEqual(askHtmlUnescaped(s), [s.startsWith('ask(\'x\', {\n') ? 3 : 1], s);
  assert.deepEqual(askHtmlUnescaped('a\nb\n' + bad[0]), [3], '报对行号');
  const good = [
    "ask('恢复？', { text: `它因为 ${row.quarantine.advisory} 被自动停用过。` })",
    "ask('x', { html: `<b>${esc(name)}</b> 共 ${list.length} 个${on ? '（开着）' : ''}` })",
    "ask('x', { html: `改动：${fileList(files)}${svSyncWarn()}`, fields: [{ label: `${raw}` }] })",
    "ask('x', { html: `<p>${pre}</p>` }) // guard:ok pre 逐项 esc 过",
    "ask('x', { html: '<b>常量</b>' + notes })",
    "function ask(title, { html = '' } = {}) { el.innerHTML = `<p>${html}</p>`; }",
    "lpNotify.ask(); x.ask({ html: `${raw}` })",
  ];
  for (const s of good) assert.deepEqual(askHtmlUnescaped(s), [], s);
});

test('12-19 守卫 ask-html 收紧：整段必须就是一次安全函数调用，只沾一点 esc( 的不放行', () => {
  const bad = [
    "ask('x', { html: `${raw || esc(m)}` })",
    "ask('x', { html: `${esc(a) + b}` })",
    "ask('x', { html: `${esc(a).replace(/x/, y)}` })",
    "ask('x', { html: `${wrap(esc(a))}` })",
    "ask('x', { html: `${list.map((x) => esc(x)).join('<br>')}` })",
    "ask('x', { html: `${Number(n) + suffix}` })",
  ];
  for (const s of bad) assert.deepEqual(askHtmlUnescaped(s), [1], s);
  const good = [
    "ask('x', { html: `${Number(n)} 个 ${esc(f(a, ')'))} ${fileList(xs.map((x) => `${x}`))}` })",
    "ask('x', { html: `${ esc(a) }${xs.length}${on ? '开' : '关'}` })",
    "ask('x', { html: `${raw || esc(m)}` }) // guard:ok raw 是常量 HTML",
  ];
  for (const s of good) assert.deepEqual(askHtmlUnescaped(s), [], s);
});
