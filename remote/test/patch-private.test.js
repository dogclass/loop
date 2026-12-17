'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { privateDiagnostics, patchAdded, credentialValue, redactStyle, styleWhere } = require('../flow-private-output.js');

// 假邮箱、假令牌在运行时拼出来，源码里不出现字面量（tools/check-private-diff.js 会查字面量）。
const mail = 'fixture' + '@' + 'example.invalid';
const token = 'sk' + '-' + 'a'.repeat(24);
const patch = [
  'diff --git a/remote/test/a.test.js b/remote/test/a.test.js',
  'index 1111111..2222222 100644',
  '--- a/remote/test/a.test.js',
  '+++ b/remote/test/a.test.js',
  '@@ -10,4 +10,5 @@ test(',
  `   const who = '${mail}';`,
  `-  const old = '${token}';`,
  '+  const fresh = 1;',
  `+  const leak = '${token}';`,
  '   done();',
  '+++ not a header inside hunk',
  'diff --git a/new.txt b/new.txt',
  'new file mode 100644',
  '--- /dev/null',
  '+++ b/new.txt',
  '@@ -0,0 +1,2 @@',
  '+line one',
  `+mail ${mail}`,
  '\\ No newline at end of file',
  '',
].join('\n');

test('补丁新增内容带文件和新行号；上下文行、删除行和头部不算', () => {
  const added = patchAdded(patch);
  assert.deepEqual(added.map(a => [a.file, a.line, a.text]), [
    ['remote/test/a.test.js', 11, '  const fresh = 1;'],
    ['remote/test/a.test.js', 12, `  const leak = '${token}';`],
    ['remote/test/a.test.js', 14, '++ not a header inside hunk'],
    ['new.txt', 1, 'line one'],
    ['new.txt', 2, `mail ${mail}`],
  ]);
});

test('样式命中只看新增行并报位置（不带 exact，不作废整单）；只在上下文或删除行里的不算', () => {
  const d = privateDiagnostics();
  assert.deepEqual(d.patchHits(Buffer.from(patch)), [{ file: 'remote/test/a.test.js', line: 12 }, { file: 'new.txt', line: 2 }]);
  assert.deepEqual(styleWhere(patch), ['remote/test/a.test.js 第 12 行', 'new.txt 第 2 行']);
  const contextOnly = patch.split('\n').filter(l => !/leak|^\+mail/.test(l)).join('\n');
  assert.deepEqual(d.patchHits(Buffer.from(contextOnly)), []);
  assert.equal(d.exact(Buffer.from(patch)), false);
});

test('当单凭据原文出现在补丁里：带 exact，能定位到新增行就报位置，在上下文里也拦', () => {
  const d = privateDiagnostics(), cred = 'provider-fixture-' + '9'.repeat(16);
  d.remember(cred);
  const added = patch.replace('+  const fresh = 1;', `+  const fresh = '${cred}';`);
  assert.deepEqual(d.patchHits(Buffer.from(added)), [{ file: 'remote/test/a.test.js', line: 11, exact: true }]);
  const ctx = patch.replace('done();', `done('${cred}');`).split('\n').filter(l => !/leak|^\+mail/.test(l)).join('\n');
  assert.deepEqual(d.patchHits(Buffer.from(ctx)), [{ file: '', line: 0, exact: true }]);
});

test('二进制补丁数据行（base85）不按样式看；二进制原始字节只认当单凭据原文', () => {
  const bin = ['diff --git a/x.bin b/x.bin', 'new file mode 100644', 'index 0000000..3333333', 'GIT binary patch', 'literal 12', `z${token}`, '', 'literal 0', 'HcmV?d00001', ''].join('\n');
  const d = privateDiagnostics();
  assert.deepEqual(d.patchHits(Buffer.from(bin)), []);
  const scan = d.scanChunks();
  assert.equal(scan(Buffer.from('font bytes ' + token + ' ' + mail)), false);
  const cred = 'provider-fixture-' + '7'.repeat(16);
  d.remember(cred);
  assert.equal(d.scanChunks()(Buffer.from('xx' + cred + 'yy')), true);
});

test('登录材料：token_type 这类类型标记和太短的值不算当单凭据（12-06 曾把「Bearer」当凭据整单作废）', () => {
  assert.equal(credentialValue('token_type', 'Bearer'), false);
  assert.equal(credentialValue('tokenType', 'Bearer' + 'x'.repeat(10)), false);
  assert.equal(credentialValue('accessToken', 'abc'), false);
  assert.equal(credentialValue('refresh_token', '1//' + 'x'.repeat(40)), true);
  assert.equal(credentialValue('expiry', 'x'.repeat(40)), false);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-cred-'));
  try {
    const access = 'ya29.' + 'q'.repeat(60), file = path.join(dir, 'login.json');
    fs.writeFileSync(file, JSON.stringify({ access_token: access, token_type: 'Bearer', id_token_email: mail, expiry: '2026-12-31' }));
    const d = privateDiagnostics(), fd = fs.openSync(file, 'r');
    try { d.credential(fd); } finally { fs.closeSync(fd); }
    const p = 'diff --git a/t.js b/t.js\n--- a/t.js\n+++ b/t.js\n@@ -1,1 +1,2 @@\n x\n+headers.authorization = "Bearer " + key;\n';
    assert.deepEqual(d.patchHits(Buffer.from(p)), []);
    assert.equal(d.exact('authorization: Bearer ' + access), true);
    assert.equal(d.exact('mail ' + mail), true);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('打码：样式命中和当单凭据原文都换成 [已打码]，原文不留；网关的环境变量引用不动', () => {
  const d = privateDiagnostics(), cred = 'provider-fixture-' + '5'.repeat(16), auth = 'Bear' + 'er abc.def';
  d.remember(cred);
  const raw = `ok 1 - 目标 ${mail}\nheader ${auth}\nleak ${token} ${cred} "${JSON.stringify(cred).slice(1, -1)}"\n`;
  const out = d.redact(raw);
  for (const s of [mail, 'abc.def', token, cred]) assert.equal(out.includes(s), false, s);
  assert.equal(out.includes('fixture'), false); // 邮箱整段打码，不留前半截
  assert.match(out, /ok 1 - 目标 \[已打码\]/);
  assert.equal(d.exact(out), false);
  const gw = '{"apiKey":"{env:VPSC_GATEWAY_AUTH}"}';
  assert.equal(redactStyle(gw), gw);
});

test('执行者报错正文只记长得像凭据的片段：普通命令、代码、额度提示不算当单凭据（12-12 长单换账号后整单被误杀）', () => {
  const d = privateDiagnostics(), key = 'sk-' + 'a1B2'.repeat(6), tok = 'tok' + '7Zq'.repeat(8);
  d.rememberError([
    "'use strict';",
    '$ node tools/guard.js',
    'Your workspace is out of credits. Add credits to continue.',
    '  const rows = UX.envRows(nodes(), { cloud: Boolean(window.LP_CLOUD_IN) });',
    `401 Incorrect API key provided: ${key}`,
    `upstream said token=${tok} expired`,
  ].join('\n'));
  // 普通文字出现在新文件里不再作废
  assert.equal(d.exact(Buffer.from("'use strict';\nconst a = 1; // node tools/guard.js\nYour workspace is out of credits. Add credits to continue.\n")), false);
  // 报错里回显的密钥照样整单作废
  assert.equal(d.exact(Buffer.from(`const k = '${key}';`)), true);
  assert.equal(d.exact(Buffer.from(`x ${tok} y`)), true);
  // 原来的 remember 不变：登录材料整值照记
  const e = privateDiagnostics(); e.remember('provider-fixture-' + '3'.repeat(16));
  assert.equal(e.exact(Buffer.from('a provider-fixture-' + '3'.repeat(16) + ' b')), true);
});
