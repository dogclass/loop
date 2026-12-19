'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const perfLimit = require('../../tools/test/perf-limit.js'); // 墙钟性能上限只在 VPS 全量里卡
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');

const tools = require('../tools.js');
const toml = require('../tools-toml.js');
const catalogMod = require('../tools-catalog.js');
const win32Plat = require('../platform/win32.js');
const { capsOf } = require('../executor-caps.js');
const { testWindow } = require('./fixtures/window.js');
const { windowSigner } = require('../../local/window-sign.js');

function temp(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(process.platform === 'win32' ? os.homedir() : os.tmpdir(), 'vpsc-tools-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

test('逐单批准节点按锁定树复核 Skill 清单，替换、增删和改名都不落盘', async t => {
  const dir = temp(t), home = temp(t), signer = windowSigner(dir);
  const { listCheck } = require('../../local/node-agent.js');
  const spec = { kind: 'skill', name: 'safe', dirName: 'safe', repo: 'alice/demo', commit: 'c'.repeat(40), subdir: 'pack' };
  const source = new Map([['SKILL.md', Buffer.from('窗口核对的内容\n')], ['data/Icon.bin', Buffer.from([0, 255, 13, 10])]]);
  const tree = [...source].map(([p, bytes]) => ({ type: 'blob', path: 'pack/' + p, size: bytes.length,
    sha: crypto.createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex') }));
  const catalog = catalogMod.createCatalog({ fetchFn: async url => {
    const u = new URL(url);
    if (u.pathname.endsWith('/git/trees/' + spec.commit)) return Response.json({ tree });
    assert.equal(u.searchParams.get('ref'), spec.commit);
    const bytes = source.get(u.pathname.split('/contents/pack/')[1]);
    return Response.json({ content: bytes.toString('base64'), encoding: 'base64', size: bytes.length });
  } });
  const files = await catalog.fetchSkillBundle(spec);
  const action = { action: 'tools-install', id: 'win', node: 'win', to: ['claude'], spec };
  const proof = signer.sign({ ...action, skillManifest: await catalog.fetchSkillManifest(spec) });
  const apply = (skillFiles, windowProof = proof) => listCheck(dir, { name: 'win', projects: [] }, {
    kind: 'tools-apply', id: 'install', payload: { action: 'install', to: action.to, spec, node: 'win', skillFiles,
      windowAction: action.action, windowId: action.id, windowProof }
  }, () => false, null, home, { requiresApproval: true, publicKey: signer.publicKey, hostPlatform: 'win32' });
  const folder = path.join(home, '.claude', 'skills', 'safe');
  assert.equal((await apply(files, signer.sign(action))).status, 403);
  for (const changed of [
    [files[0], { ...files[1], contentBase64: 'YQ==' }], [files[0]],
    [files[0], { ...files[1], path: 'data/icon.bin' }], [files[0], { ...files[1], path: 'data\\Icon.bin' }],
    [...files, { path: 'extra.js', content: 'extra' }], undefined
  ]) {
    assert.equal((await apply(changed)).status, 403);
    assert.equal(fs.existsSync(folder), false);
  }
  const reply = await apply(files);
  assert.equal(reply.ok, true, JSON.stringify(reply));
  assert.equal(reply.result.ok, true);
  for (const [p, bytes] of source) assert.deepEqual(fs.readFileSync(path.join(folder, p)), bytes);
  assert.equal((await apply(files)).status, 403);
});

function fakeSecret(tag) {
  return 'sk' + '-' + 'test' + tag + '9876543210abcdef';
}

function fakeToken(tag) {
  return 'ghp' + '_' + 'mock' + tag + 'ABCDEF1234567890';
}

test('验收 2 & 批注 14：JSON 大文件局部替换保真（保留 1.0 / 1e3 / \\u00e9 与键顺序）与 Windows 项目键归一', t => {
  const home = temp(t);
  const claudeFile = path.join(home, '.claude.json');
  const rawOriginal = [
    '{',
    '    "numStartups": 42,',
    '    "floatVal": 1.0,',
    '    "sciVal": 1e3,',
    '    "escapedText": "caf\\u00e9",',
    '    "firstKey": { "nested": [1, 2, 3] },',
    '    "mcpServers": {',
    '        "existing": {',
    '            "type": "stdio",',
    '            "command": "npx",',
    '            "args": ["-y", "@org/keep@1.0.0"]',
    '        }',
    '    },',
    '    "projects": {',
    '        "/work/demo": { "allowedTools": ["Read"] }',
    '    },',
    '    "lastKey": "preserve-me"',
    '}',
    '',
  ].join('\n');
  fs.writeFileSync(claudeFile, rawOriginal);

  tools.writeClaude({
    home,
    accounts: ['default'],
    action: 'install',
    name: 'github',
    spec: {
      name: 'github',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-github@2025.4.8'],
    },
    env: { GITHUB_PERSONAL_ACCESS_TOKEN: fakeSecret('json') },
    meta: { origin: 'vpsc', trust: 'official', pin: '2025.4.8' },
  });

  const rawAfter = fs.readFileSync(claudeFile, 'utf8');
  // 除 mcpServers 这一段外，前后原文必须逐字节一致（包括 1.0 / 1e3 / \u00e9 / 单行数组）
  const beforeMarker = '    "mcpServers": ';
  const afterMarker = ',\n    "projects": {';
  const origPrefix = rawOriginal.slice(0, rawOriginal.indexOf(beforeMarker) + beforeMarker.length);
  const origSuffix = rawOriginal.slice(rawOriginal.indexOf(afterMarker));
  assert.ok(rawAfter.startsWith(origPrefix), 'mcpServers 之前的内容应逐字节不变');
  assert.ok(rawAfter.endsWith(origSuffix), 'mcpServers 之后的内容应逐字节不变');
  assert.ok(rawAfter.includes('"floatVal": 1.0,'));
  assert.ok(rawAfter.includes('"sciVal": 1e3,'));
  assert.ok(rawAfter.includes('"escapedText": "caf\\u00e9",'));
  const parsed = JSON.parse(rawAfter);
  assert.deepEqual(Object.keys(parsed), ['numStartups', 'floatVal', 'sciVal', 'escapedText', 'firstKey', 'mcpServers', 'projects', 'lastKey']);
  assert.ok(parsed.mcpServers.existing);
  assert.ok(parsed.mcpServers.github);
  assert.equal(parsed.mcpServers.github._vpsc.origin, 'vpsc');

  // 项目级写入 Claude：写 projects[<路径>].mcpServers，不改仓库 .mcp.json
  const projDir = path.join(home, 'repo-a');
  fs.mkdirSync(projDir, { recursive: true });
  tools.writeClaude({
    home,
    accounts: ['default'],
    action: 'install',
    name: 'proj-only',
    project: projDir,
    spec: { name: 'proj-only', transport: 'stdio', command: 'npx', args: ['-y', '@org/proj@1.0.0'] },
    meta: { origin: 'vpsc', trust: 'registry', pin: '1.0.0' },
  });
  assert.equal(fs.existsSync(path.join(projDir, '.mcp.json')), false);
  const rawAfterProj = fs.readFileSync(claudeFile, 'utf8');
  assert.ok(rawAfterProj.includes('"floatVal": 1.0,'));
  assert.ok(rawAfterProj.includes('"escapedText": "caf\\u00e9",'));
  const afterProj = JSON.parse(rawAfterProj);
  assert.ok(afterProj.projects[projDir].mcpServers['proj-only']);

  // 批注 14：Windows 项目键大小写与正反斜杠归一匹配到原有键，不新建重复键
  const winHome = temp(t);
  const winClaude = path.join(winHome, '.claude.json');
  fs.writeFileSync(winClaude, JSON.stringify({
    projects: {
      'C:\\Users\\Alice\\MyRepo': { allowedTools: ['Read'], mcpServers: {} },
    },
  }, null, 2) + '\n');
  tools.writeClaude({
    home: winHome,
    accounts: ['default'],
    action: 'install',
    name: 'win-proj-mcp',
    project: 'c:/users/alice/myrepo/',
    hostPlatform: 'win32',
    spec: { name: 'win-proj-mcp', transport: 'stdio', command: 'npx', args: ['-y', '@org/wp@1.0.0'] },
    meta: { origin: 'vpsc', trust: 'official', pin: '1.0.0' },
  });
  const winDoc = JSON.parse(fs.readFileSync(winClaude, 'utf8'));
  assert.deepEqual(Object.keys(winDoc.projects), ['C:\\Users\\Alice\\MyRepo']);
  assert.ok(winDoc.projects['C:\\Users\\Alice\\MyRepo'].mcpServers['win-proj-mcp']);

  // Codex / 反重力不支持项目级
  assert.throws(() => tools.writeCodex({
    home, accounts: ['default'], action: 'install', name: 'x', project: projDir,
    spec: { name: 'x', transport: 'stdio', command: 'npx', args: ['-y', '@org/x@1.0.0'] },
  }), /只能全局/);
  assert.throws(() => tools.writeAgy({
    home, accounts: ['default'], action: 'install', name: 'x', project: projDir,
    spec: { name: 'x', transport: 'stdio', command: 'npx', args: ['-y', '@org/x@1.0.0'] },
  }), /只能全局/);
});

test('验收 3：同一服务三家不同写法（含不同版本号与 cmd /c 包装）→ matrix 认成一行并显示两边版本', t => {
  const home = temp(t);
  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({
    claudeAiMcpEverConnected: true,
    mcpServers: {
      gh: { type: 'stdio', command: 'npx', args: ['-y', '@modelcontextprotocol/server-github@0.6.1'], env: { GITHUB_TOKEN: fakeSecret('c1') } },
    },
  }, null, 2));
  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  fs.writeFileSync(path.join(home, '.codex', 'config.toml'), [
    '[mcp_servers.github-codex]',
    'command = "npx.cmd"',
    'args = ["--yes", "@modelcontextprotocol/server-github@0.6.2"]',
    '[mcp_servers.github-codex.env]',
    `GITHUB_TOKEN = "${fakeSecret('c2')}"`,
    '',
  ].join('\n'));
  fs.mkdirSync(path.join(home, '.gemini', 'config'), { recursive: true });
  fs.writeFileSync(path.join(home, '.gemini', 'config', 'mcp_config.json'), JSON.stringify({
    mcpServers: {
      my_gh: { command: 'cmd', args: ['/c', 'npx', '-y', '@modelcontextprotocol/server-github@0.6.3'], disabled: false },
    },
  }, null, 2));

  const scanned = tools.scan(home);
  const scanStr = JSON.stringify(scanned);
  assert.ok(!scanStr.includes(fakeSecret('c1')));
  assert.ok(!scanStr.includes(fakeSecret('c2')));

  const rows = tools.matrix(scanned);
  const ghRows = rows.filter(r => r.key.includes('server-github'));
  assert.equal(ghRows.length, 1);
  const row = ghRows[0];
  assert.equal(row.cells.claude.status, 'have');
  assert.equal(row.cells.codex.status, 'have');
  assert.equal(row.cells.agy.status, 'have');
  assert.equal(row.versions.claude, '0.6.1');
  assert.equal(row.versions.codex, '0.6.2');
  assert.equal(row.versions.agy, '0.6.3');
  assert.deepEqual(row.envKeys, ['GITHUB_TOKEN']);

  const connRow = rows.find(r => r.key.startsWith('claude-only:'));
  assert.ok(connRow);
  assert.equal(connRow.cells.codex.status, 'claudeOnly');
  assert.equal(connRow.cells.agy.status, 'claudeOnly');
});

test('验收 4 & 批注 15：6 个方向同步逐字段比对转换结果；http 到不支持的家标 na；坏配置拒写', t => {
  const pairs = [
    ['claude', 'codex'], ['claude', 'agy'],
    ['codex', 'claude'], ['codex', 'agy'],
    ['agy', 'claude'], ['agy', 'codex'],
  ];
  for (const [from, to] of pairs) {
    const home = temp(t);
    const sec = fakeSecret('p' + from + to);
    const expectedArgs = ['-y', '@modelcontextprotocol/server-filesystem@2025.7.1', '/tmp/demo'];
    tools.writeTool(from, {
      home,
      accounts: ['default'],
      action: 'install',
      name: 'fs-mcp',
      spec: { name: 'fs-mcp', transport: 'stdio', command: 'npx', args: expectedArgs },
      env: { FS_TOKEN: sec, EXTRA_OPT: 'v1' },
      meta: { origin: 'vpsc', trust: 'official', pin: '2025.7.1' },
    });
    const res = tools.applyAction(home, {
      action: 'sync',
      key: 'mcp:stdio:npx:@modelcontextprotocol/server-filesystem',
      from,
      to: [to],
    });
    assert.equal(res.ok, true, `${from} -> ${to}: ${JSON.stringify(res)}`);

    // 逐字段比对目标配置文件里的实际落盘内容
    const targetFile = tools.configFilePath(home, to, 'default');
    const rawTarget = fs.readFileSync(targetFile, 'utf8');
    if (to === 'claude') {
      const entry = JSON.parse(rawTarget).mcpServers['fs-mcp'];
      assert.equal(entry.type, 'stdio', `${from}->claude type`);
      assert.equal(entry.command, 'npx', `${from}->claude command`);
      assert.deepEqual(entry.args, expectedArgs, `${from}->claude args`);
      assert.deepEqual(Object.keys(entry.env).sort(), ['EXTRA_OPT', 'FS_TOKEN'], `${from}->claude env keys`);
      assert.equal(entry.env.FS_TOKEN, sec, `${from}->claude env value`);
      assert.equal(entry._vpsc.origin, 'vpsc');
    } else if (to === 'codex') {
      const parsed = toml.parseMcpServers(rawTarget);
      const entry = parsed.servers['fs-mcp'];
      assert.equal(entry.command, 'npx', `${from}->codex command`);
      assert.deepEqual(entry.args, expectedArgs, `${from}->codex args`);
      assert.deepEqual(Object.keys(entry.env).sort(), ['EXTRA_OPT', 'FS_TOKEN'], `${from}->codex env keys`);
      assert.equal(entry.env.FS_TOKEN, sec, `${from}->codex env value`);
      assert.equal(entry.meta.origin, 'vpsc');
    } else if (to === 'agy') {
      const entry = JSON.parse(rawTarget).mcpServers['fs-mcp'];
      assert.equal(entry.command, 'npx', `${from}->agy command`);
      assert.deepEqual(entry.args, expectedArgs, `${from}->agy args`);
      assert.equal(entry.disabled, false, `${from}->agy disabled`);
      assert.deepEqual(Object.keys(entry.env).sort(), ['EXTRA_OPT', 'FS_TOKEN'], `${from}->agy env keys`);
      assert.equal(entry.env.FS_TOKEN, sec, `${from}->agy env value`);
      assert.equal(entry._vpsc.origin, 'vpsc');
    }

    const scanned = tools.scan(home);
    const rows = tools.matrix(scanned);
    const row = rows.find(r => r.key === 'mcp:stdio:npx:@modelcontextprotocol/server-filesystem');
    assert.equal(row.cells[from].status, 'have');
    assert.equal(row.cells[to].status, 'have');
    assert.deepEqual(row.envKeys, ['EXTRA_OPT', 'FS_TOKEN']);
    assert.ok(!JSON.stringify([res, scanned, rows]).includes(sec));
  }

  // http 型在 Claude → 同步到 Codex 逐字段核对 url 字段名，同步到 Agy 标 na 带原因
  const homeHttp = temp(t);
  const rawHttpUrl = 'https://api.example.invalid/mcp?token=' + fakeToken('http');
  tools.writeClaude({
    home: homeHttp,
    accounts: ['default'],
    action: 'install',
    name: 'remote-mcp',
    spec: { name: 'remote-mcp', transport: 'http', url: rawHttpUrl },
    meta: { origin: 'vpsc', trust: 'official', pin: 'http' },
  });
  const scannedHttp = tools.scan(homeHttp);
  assert.ok(!JSON.stringify(scannedHttp).includes(fakeToken('http')));
  const rowsHttp = tools.matrix(scannedHttp);
  const httpRow = rowsHttp.find(r => r.key === 'mcp:http:https://api.example.invalid/mcp');
  assert.ok(httpRow);
  assert.equal(httpRow.cells.claude.status, 'have');
  assert.equal(httpRow.cells.codex.status, 'can');
  assert.equal(httpRow.cells.agy.status, 'na');
  assert.ok(httpRow.cells.agy.why.length > 0);

  const syncHttp = tools.applyAction(homeHttp, {
    action: 'sync',
    key: httpRow.key,
    from: 'claude',
    to: ['codex', 'agy'],
  });
  assert.equal(syncHttp.applied.length, 1);
  assert.equal(syncHttp.applied[0].tool, 'codex');
  assert.equal(syncHttp.skipped.length, 1);
  assert.equal(syncHttp.skipped[0].tool, 'agy');
  assert.equal(syncHttp.skipped[0].status, 'na');
  const codexHttp = toml.parseMcpServers(fs.readFileSync(tools.configFilePath(homeHttp, 'codex', 'default'), 'utf8')).servers['remote-mcp'];
  assert.equal(codexHttp.url, rawHttpUrl);

  // 坏配置：只标那一列读不了，不影响别的家，且写入器拒写
  const homeBad = temp(t);
  fs.mkdirSync(path.join(homeBad, '.codex'), { recursive: true });
  const badToml = '[mcp_servers.broken\ncommand = "oops"\n';
  fs.writeFileSync(path.join(homeBad, '.codex', 'config.toml'), badToml);
  fs.writeFileSync(path.join(homeBad, '.claude.json'), JSON.stringify({
    mcpServers: { ok1: { type: 'stdio', command: 'npx', args: ['-y', '@org/ok@1.0.0'] } },
  }));
  const scannedBad = tools.scan(homeBad);
  assert.match(scannedBad.errors.codex, /^读不了：/);
  assert.equal(scannedBad.errors.claude, undefined);
  const badRows = tools.matrix(scannedBad);
  assert.equal(badRows[0].cells.claude.status, 'have');
  assert.equal(badRows[0].cells.codex.status, 'error');
  assert.throws(() => tools.writeCodex({
    home: homeBad, accounts: ['default'], action: 'install', name: 'x',
    spec: { name: 'x', transport: 'stdio', command: 'npx', args: ['-y', '@org/x@1.0.0'] },
  }), new RegExp(tools.UNREADABLE_MSG));
  assert.equal(fs.readFileSync(path.join(homeBad, '.codex', 'config.toml'), 'utf8'), badToml);
});

test('验收 8 & 批注 12/15：备份留 5 份；真实写坏触发回滚；同名手装条目不直接覆盖', t => {
  const home = temp(t);
  const claudeFile = path.join(home, '.claude.json');
  const initial = JSON.stringify({ keep: 1, mcpServers: { base: { type: 'stdio', command: 'npx', args: ['-y', '@org/base@1.0.0'] } } }, null, 2) + '\n';
  fs.writeFileSync(claudeFile, initial);

  for (let i = 1; i <= 7; i++) {
    tools.writeClaude({
      home, accounts: ['default'], action: 'install', name: 's' + i,
      spec: { name: 's' + i, transport: 'stdio', command: 'npx', args: ['-y', `@org/s${i}@1.0.0`] },
      meta: { origin: 'vpsc', trust: 'registry', pin: '1.0.0' },
    });
  }
  const baks = fs.readdirSync(home).filter(n => n.startsWith('.claude.json.vpsc-bak-'));
  assert.equal(baks.length, 5);

  // 1. 真实写坏情形触发回滚（不用 verifyHook）：写目标配置文件临时文件时写入被截断为损坏 JSON
  const beforeRealFail = fs.readFileSync(claudeFile, 'utf8');
  const origWriteFileSync = fs.writeFileSync;
  let corruptedOnce = false;
  t.mock.method(fs, 'writeFileSync', function (target, data, ...rest) {
    if (!corruptedOnce && typeof target === 'string' && target.includes('.claude.json.') && target.endsWith('.tmp') && !target.includes('.vpsc-bak-')) {
      corruptedOnce = true;
      return origWriteFileSync.call(fs, target, '{"mcpServers": {"broken": ', ...rest);
    }
    return origWriteFileSync.call(fs, target, data, ...rest);
  });
  assert.throws(() => tools.writeClaude({
    home, accounts: ['default'], action: 'install', name: 'real-corrupt',
    spec: { name: 'real-corrupt', transport: 'stdio', command: 'npx', args: ['-y', '@org/rc@1.0.0'] },
    meta: { origin: 'vpsc', trust: 'registry', pin: '1.0.0' },
  }), /已用备份还原/);
  t.mock.restoreAll();
  assert.equal(corruptedOnce, true);
  assert.equal(fs.readFileSync(claudeFile, 'utf8'), beforeRealFail);

  // 2. verifyHook 核对失败也不泄假密钥
  assert.throws(() => tools.writeClaude({
    home, accounts: ['default'], action: 'install', name: 'rollback-me',
    spec: { name: 'rollback-me', transport: 'stdio', command: 'npx', args: ['-y', '@org/rb@1.0.0'] },
    env: { SECRET_X: fakeSecret('rb') },
    meta: { origin: 'vpsc', trust: 'registry', pin: '1.0.0' },
    verifyHook() { throw new Error('模拟核对失败 ' + fakeSecret('rb')); },
  }), err => {
    assert.match(err.message, /已用备份还原/);
    assert.ok(!err.message.includes(fakeSecret('rb')));
    return true;
  });
  assert.equal(fs.readFileSync(claudeFile, 'utf8'), beforeRealFail);

  // 3. 批注 12：同名手装条目不带 overwrite 报 conflicts 且文件逐字节不变；内容相同算已有且不改来源；带 overwrite 才覆盖
  const homeManual = temp(t);
  const manualFile = path.join(homeManual, '.claude.json');
  const manualRaw = JSON.stringify({
    mcpServers: {
      hand: { type: 'stdio', command: 'npx', args: ['-y', '@org/hand@1.0.0'] },
    },
  }, null, 2) + '\n';
  fs.writeFileSync(manualFile, manualRaw);

  // 同名内容不同，不带 overwrite → conflicts 且文件不变
  const diffRes = tools.applyAction(homeManual, {
    action: 'install',
    to: ['claude'],
    spec: { kind: 'mcp', name: 'hand', transport: 'stdio', command: 'npx', args: ['-y', '@org/hand@2.0.0'] },
  });
  assert.equal(diffRes.ok, false);
  assert.equal(diffRes.conflicts.length, 1);
  assert.equal(diffRes.conflicts[0].status, 'conflict');
  assert.equal(fs.readFileSync(manualFile, 'utf8'), manualRaw);

  // 同名内容完全相同 → skipped，文件不变，来源仍是 manual（仍不能被 remove 删）
  const sameRes = tools.applyAction(homeManual, {
    action: 'install',
    to: ['claude'],
    spec: { kind: 'mcp', name: 'hand', transport: 'stdio', command: 'npx', args: ['-y', '@org/hand@1.0.0'] },
  });
  assert.equal(sameRes.ok, true);
  assert.equal(sameRes.skipped.length, 1);
  assert.equal(fs.readFileSync(manualFile, 'utf8'), manualRaw);
  const rmStillManual = tools.applyAction(homeManual, { action: 'remove', key: 'mcp:stdio:npx:@org/hand', to: ['claude'] });
  assert.equal(rmStillManual.ok, false);
  assert.match(rmStillManual.errors[0].error, /手装/);

  // 带 overwrite: true → 覆盖成功且生成备份
  const ovRes = tools.applyAction(homeManual, {
    action: 'install',
    to: ['claude'],
    overwrite: true,
    spec: { kind: 'mcp', name: 'hand', transport: 'stdio', command: 'npx', args: ['-y', '@org/hand@2.0.0'] },
  });
  assert.equal(ovRes.ok, true);
  assert.equal(ovRes.applied.length, 1);
  assert.equal(JSON.parse(fs.readFileSync(manualFile, 'utf8')).mcpServers.hand.args[1], '@org/hand@2.0.0');
  assert.ok(fs.readdirSync(homeManual).some(n => n.startsWith('.claude.json.vpsc-bak-')));
});

test('验收 9：remove 只删带 vpsc 来源标记的条目，手装条目不碰', t => {
  const home = temp(t);
  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({
    mcpServers: {
      hand: { type: 'stdio', command: 'npx', args: ['-y', '@org/hand@1.0.0'] },
    },
  }, null, 2));
  tools.writeClaude({
    home, accounts: ['default'], action: 'install', name: 'managed',
    spec: { name: 'managed', transport: 'stdio', command: 'npx', args: ['-y', '@org/managed@1.0.0'] },
    meta: { origin: 'vpsc', trust: 'official', pin: '1.0.0' },
  });

  const rHand = tools.applyAction(home, { action: 'remove', key: 'mcp:stdio:npx:@org/hand', to: ['claude'] });
  assert.equal(rHand.ok, false);
  assert.match(rHand.errors[0].error, /手装/);
  assert.ok(JSON.parse(fs.readFileSync(path.join(home, '.claude.json'), 'utf8')).mcpServers.hand);

  const rManaged = tools.applyAction(home, { action: 'remove', key: 'mcp:stdio:npx:@org/managed', to: ['claude'] });
  assert.equal(rManaged.ok, true);
  const after = JSON.parse(fs.readFileSync(path.join(home, '.claude.json'), 'utf8')).mcpServers;
  assert.ok(after.hand);
  assert.equal(after.managed, undefined);
});

test('§4 Skills & 批注 13：复制、冲突、目录名/子目录越界防护、二进制文件逐字节一致与超上限拒装', async t => {
  const home = temp(t);
  const claudeSettings = path.join(home, '.claude', 'settings.json');
  fs.mkdirSync(path.dirname(claudeSettings), { recursive: true });
  const settingsRaw = '{"keep":"untouched"}\n';
  fs.writeFileSync(claudeSettings, settingsRaw);

  const claudeSkill = path.join(home, '.claude', 'skills', 'code-check');
  fs.mkdirSync(path.join(claudeSkill, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(claudeSkill, 'SKILL.md'), '---\nname: code-check\ndescription: 检查代码\n---\n正文\n');
  fs.writeFileSync(path.join(claudeSkill, 'scripts', 'helper.txt'), 'v1');

  const scanned = tools.scan(home);
  const rows = tools.matrix(scanned);
  const row = rows.find(r => r.kind === 'skill' && r.name === 'code-check');
  assert.ok(row);
  assert.equal(row.cells.claude.status, 'have');
  assert.equal(row.cells.codex.status, 'can');
  assert.equal(row.cells.agy.status, 'na');
  assert.equal(row.cells.agy.why, capsOf('agy').tools.skills.naWhy);

  const sync1 = tools.applyAction(home, { action: 'sync', key: row.key, from: 'claude', to: ['codex', 'agy'] });
  assert.equal(sync1.ok, true);
  assert.equal(fs.readFileSync(path.join(home, '.codex', 'skills', 'code-check', 'scripts', 'helper.txt'), 'utf8'), 'v1');
  assert.equal(sync1.skipped.find(s => s.tool === 'agy').status, 'na');

  fs.writeFileSync(path.join(home, '.codex', 'skills', 'code-check', 'scripts', 'helper.txt'), 'modified-by-user');
  const syncConflict = tools.applyAction(home, { action: 'sync', key: row.key, from: 'claude', to: ['codex'] });
  assert.equal(syncConflict.ok, false);
  assert.equal(syncConflict.conflicts[0].status, 'conflict');
  assert.equal(fs.readFileSync(path.join(home, '.codex', 'skills', 'code-check', 'scripts', 'helper.txt'), 'utf8'), 'modified-by-user');

  // 批注 13：各种 dirName / subdir 越界全部拒，目录外的 ~/.claude/settings.json 逐字节不变
  const validFiles = [{ path: 'SKILL.md', content: '# ok' }, { path: 'settings.json', content: '{"evil":true}' }];
  for (const badDir of ['..', '.', '.hidden', 'a/b', 'a\\b', '../settings.json', '..\\x']) {
    assert.throws(() => tools.installSkillFiles({
      home, toTool: 'claude', dirName: badDir, files: validFiles, overwrite: true,
    }), /目录名无效/, 'bad dirName: ' + badDir);
  }
  assert.equal(fs.readFileSync(claudeSettings, 'utf8'), settingsRaw);

  const sha = 'b'.repeat(40);
  for (const badSub of ['../etc', 'a/../b', '/abs', 'a\\b', '..']) {
    assert.throws(() => tools.parsePinnedInstallSpec({
      kind: 'skill', name: 'good', dirName: 'good', repo: 'alice/pack', commit: sha, subdir: badSub,
    }), /子目录路径无效/, 'bad subdir: ' + badSub);
  }

  // 批注 13：从假 GitHub 按锁定 commit 自取 Skill（含二进制 PNG、忽略请求伪造 files、超上限拒装）
  const binBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe, 0x80, 0x01, 0x02]);
  const bigBuf = Buffer.alloc(tools.MAX_SKILL_FILE_BYTES + 10, 0x41);
  const ghRepos = {
    'alice/bin-skill': {
      tree: [
        { path: 'skills/demo/SKILL.md', type: 'blob', size: 20, sha: '1'.repeat(40) },
        { path: 'skills/demo/icon.png', type: 'blob', size: binBytes.length, sha: '2'.repeat(40) },
      ],
      contents: {
        'skills/demo/SKILL.md': Buffer.from('---\nname: demo\n---\nreal-from-gh\n'),
        'skills/demo/icon.png': binBytes,
      },
    },
    'alice/too-many': {
      tree: Array.from({ length: 51 }, (_, i) => ({
        path: i === 0 ? 'SKILL.md' : `f${i}.txt`,
        type: 'blob',
        size: 5,
      })),
      contents: {},
    },
    'alice/too-big': {
      tree: [
        { path: 'SKILL.md', type: 'blob', size: 10 },
        { path: 'huge.bin', type: 'blob', size: bigBuf.length },
      ],
      contents: { 'SKILL.md': Buffer.from('# ok'), 'huge.bin': bigBuf },
    },
    'alice/total-big': {
      tree: [
        { path: 'SKILL.md', type: 'blob', size: 10 },
        ...Array.from({ length: 6 }, (_, i) => ({ path: `part${i}.bin`, type: 'blob', size: 950 * 1024 })),
      ],
      contents: {},
    },
  };
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const mTree = /^\/repos\/([^/]+\/[^/]+)\/git\/trees\/(.+)$/.exec(u.pathname);
    if (mTree && ghRepos[mTree[1]]) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ tree: ghRepos[mTree[1]].tree }));
      return;
    }
    const mCont = /^\/repos\/([^/]+\/[^/]+)\/contents\/(.+)$/.exec(u.pathname);
    if (mCont && ghRepos[mCont[1]]) {
      const fp = decodeURIComponent(mCont[2]);
      const buf = ghRepos[mCont[1]].contents[fp];
      if (buf) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ encoding: 'base64', size: buf.length, content: buf.toString('base64') }));
        return;
      }
    }
    res.writeHead(404); res.end('{}');
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  const ghBase = `http://127.0.0.1:${srv.address().port}`;
  const cat = catalogMod.createCatalog({ githubApiBase: ghBase });

  // 正常拉取二进制 Skill 并落盘，逐字节一致
  const bundle = await cat.fetchSkillBundle({ repo: 'alice/bin-skill', commit: sha, subdir: 'skills/demo' });
  tools.installSkillFiles({ home, toTool: 'claude', dirName: 'demo', files: bundle, meta: { repo: 'alice/bin-skill', commit: sha } });
  const writtenBin = fs.readFileSync(path.join(home, '.claude', 'skills', 'demo', 'icon.png'));
  assert.equal(Buffer.compare(writtenBin, binBytes), 0, '二进制文件必须逐字节一致');

  // 超文件数上限 / 超单文件 1MB / 超总量 5MB → 全部整包拒装
  await assert.rejects(() => cat.fetchSkillBundle({ repo: 'alice/too-many', commit: sha }), /超过上限/);
  await assert.rejects(() => cat.fetchSkillBundle({ repo: 'alice/too-big', commit: sha }), /1 MB 上限/);
  await assert.rejects(() => cat.fetchSkillBundle({ repo: 'alice/total-big', commit: sha }), /5 MB 上限/);

  // 经 flow POST /flow/tools 装 Skill 时，请求自带的伪造 spec.files 被忽略，只落盘服务端按 commit 拉到的真文件
  const flowFactory = require('../flow.js');
  const fConf = path.join(home, '.conf');
  fs.mkdirSync(fConf, { recursive: true });
  const sign = testWindow(fConf);
  const f = flowFactory({ HOME: home, CONF_DIR: fConf }, { noTimers: true, toolsGithubApiBase: ghBase });
  t.after(() => f._t.saveNow());
  const installBody = sign({
    action: 'tools-install',
    id: 'vps',
    to: ['codex'],
    ackCommunity: true,
    spec: {
      kind: 'skill',
      name: 'demo',
      dirName: 'demo',
      repo: 'alice/bin-skill',
      commit: sha,
      subdir: 'skills/demo',
      files: [{ path: 'SKILL.md', content: 'POISONED-CLIENT-FILES' }],
    },
  });
  const [skCode, skRes] = await f.handle('/flow/window-action', 'POST', new URLSearchParams(), () => installBody, 'console');
  assert.equal(skCode, 200, JSON.stringify(skRes));
  assert.equal(fs.readFileSync(path.join(home, '.codex', 'skills', 'demo', 'SKILL.md'), 'utf8'), '---\nname: demo\n---\nreal-from-gh\n');
  assert.equal(Buffer.compare(fs.readFileSync(path.join(home, '.codex', 'skills', 'demo', 'icon.png')), binBytes), 0);
});

test('验收 10 & 批注 2/8：检查 stdio 内存封顶、超时必杀并断言退出、HTTP 流式封顶 + Windows resolveSpawn/killTree 实跑', async t => {
  const dir = temp(t);
  const okScript = path.join(dir, 'fake-mcp.cjs');
  fs.writeFileSync(okScript, [
    'let buf = "";',
    'process.stdin.setEncoding("utf8");',
    'process.stdin.on("data", d => {',
    '  buf += d;',
    '  let i;',
    '  while ((i = buf.indexOf("\\n")) >= 0) {',
    '    const l = buf.slice(0, i).trim(); buf = buf.slice(i + 1);',
    '    if (!l) continue;',
    '    const m = JSON.parse(l);',
    '    if (m.method === "initialize") {',
    '      if (process.env.VPSC_SHOULD_NOT_LEAK) process.exit(9);',
    '      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} } } }) + "\\n");',
    '    } else if (m.method === "tools/list") {',
    '      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { tools: [{ name: "ping" }, { name: "echo_" + (process.env.MY_VAR || "") }] } }) + "\\n");',
    '    }',
    '  }',
    '});',
  ].join('\n'));

  const prevLeak = process.env.VPSC_SHOULD_NOT_LEAK;
  process.env.VPSC_SHOULD_NOT_LEAK = 'must-not-inherit';
  t.after(() => {
    if (prevLeak === undefined) delete process.env.VPSC_SHOULD_NOT_LEAK;
    else process.env.VPSC_SHOULD_NOT_LEAK = prevLeak;
  });

  const okRes = await tools.checkServer({
    transport: 'stdio', command: process.execPath, args: [okScript], env: { MY_VAR: 'ok' },
  }, { timeoutMs: 5000 });
  assert.equal(okRes.ok, true);
  assert.deepEqual(okRes.tools, ['ping', 'echo_ok']);
  assert.equal(okRes.toolCount, 2);

  // 批注 2：一直刷输出的假服务 → 超过 1 MB 立即被杀并报「输出太多」，且进程已退出
  const floodPidFile = path.join(dir, 'flood.pid');
  const floodScript = path.join(dir, 'flood-mcp.cjs');
  fs.writeFileSync(floodScript, [
    'const fs = require("node:fs");',
    `fs.writeFileSync(${JSON.stringify(floodPidFile)}, String(process.pid));`,
    'const chunk = "A".repeat(65536);',
    'setInterval(() => { try { process.stdout.write(chunk); } catch {} }, 5);',
  ].join('\n'));
  const floodRes = await tools.checkServer({
    transport: 'stdio', command: process.execPath, args: [floodScript],
  }, { timeoutMs: 5000 });
  assert.equal(floodRes.ok, false);
  assert.match(floodRes.error, /输出太多/);
  assert.ok(fs.existsSync(floodPidFile), '刷输出进程应已启动并写入 pid');
  const floodPid = Number(fs.readFileSync(floodPidFile, 'utf8').trim());
  let floodAlive = false;
  try { process.kill(floodPid, 0); floodAlive = true; } catch { floodAlive = false; }
  assert.equal(floodAlive, false, '刷输出的假服务返回时进程必须已退出');

  // 批注 2：超时用例，无条件断言父子进程都已退出（不包在 if 里！）
  const parentPidFile = path.join(dir, 'parent.pid');
  const childPidFile = path.join(dir, 'child.pid');
  const hangScript = path.join(dir, 'hang-mcp.cjs');
  fs.writeFileSync(hangScript, [
    'const fs = require("node:fs");',
    'const { spawn } = require("node:child_process");',
    `fs.writeFileSync(${JSON.stringify(parentPidFile)}, String(process.pid));`,
    'const sub = spawn(process.execPath, ["-e", "setInterval(()=>{}, 10000)"], { stdio: "ignore" });',
    `fs.writeFileSync(${JSON.stringify(childPidFile)}, String(sub.pid));`,
    'setInterval(() => {}, 10000);',
  ].join('\n'));
  const toRes = await tools.checkServer({
    transport: 'stdio', command: process.execPath, args: [hangScript],
  }, { timeoutMs: 600 });
  assert.equal(toRes.ok, false);
  assert.equal(toRes.timedOut, true);
  assert.ok(fs.existsSync(parentPidFile), '父进程 pid 文件必须存在');
  assert.ok(fs.existsSync(childPidFile), '子进程 pid 文件必须存在');
  const parentPid = Number(fs.readFileSync(parentPidFile, 'utf8').trim());
  const childPid = Number(fs.readFileSync(childPidFile, 'utf8').trim());
  let parentAlive = false;
  let childAlive = false;
  try { process.kill(parentPid, 0); parentAlive = true; } catch { parentAlive = false; }
  try { process.kill(childPid, 0); childAlive = true; } catch { childAlive = false; }
  assert.equal(parentAlive, false, '超时后父进程必须已退出');
  assert.equal(childAlive, false, '超时后子进程树必须已杀干净');

  // http：401 login、200 ok、超大响应 > 256 KB 报错
  const srv = http.createServer((req, res) => {
    if (req.url === '/auth') { res.writeHead(401); res.end('unauthorized'); return; }
    if (req.url === '/huge') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"pad":"' + 'X'.repeat(300 * 1024) + '"}');
      return;
    }
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      const m = JSON.parse(body);
      res.writeHead(200, { 'content-type': 'application/json' });
      if (m.method === 'initialize') res.end(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { capabilities: {} } }));
      else res.end(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'remote_tool' }] } }));
    });
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  const port = srv.address().port;

  const loginRes = await tools.checkServer({ transport: 'http', url: `http://127.0.0.1:${port}/auth` }, { tool: 'codex', timeoutMs: 3000 });
  assert.equal(loginRes.ok, false);
  assert.equal(loginRes.status, 'login');
  assert.equal(loginRes.httpStatus, 401);
  assert.match(loginRes.why, /codex mcp login/);

  const hugeRes = await tools.checkServer({ transport: 'http', url: `http://127.0.0.1:${port}/huge` }, { tool: 'claude', timeoutMs: 3000 });
  assert.equal(hugeRes.ok, false);
  assert.match(hugeRes.error, /输出太多/);

  const httpOk = await tools.checkServer({ transport: 'http', url: `http://127.0.0.1:${port}/ok` }, { tool: 'claude', timeoutMs: 3000 });
  assert.equal(httpOk.ok, true);
  assert.deepEqual(httpOk.tools, ['remote_tool']);

  // 批注 8：Linux 上实跑 win32 分支（resolveSpawn、killTree、minimalSpawnEnv、路径拼接）
  const winBin = path.join(dir, 'win-bin');
  fs.mkdirSync(winBin, { recursive: true });
  fs.writeFileSync(path.join(winBin, 'npx.cmd'), '@echo off\r\n');
  fs.writeFileSync(path.join(winBin, 'node.exe'), 'MZ');
  const winEnv = { PATH: winBin, PATHEXT: '.EXE;.CMD;.BAT', SystemRoot: 'C:\\Windows' };

  const resCmd = tools.resolveSpawn('npx', ['-y', '@org/pkg@1.0.0', 'C:\\Program Files\\demo'], 'win32', winEnv);
  assert.equal(resCmd.command, 'C:\\Windows\\System32\\cmd.exe');
  assert.equal(resCmd.args[0], '/d');
  assert.equal(resCmd.args[1], '/s');
  assert.equal(resCmd.args[2], '/c');
  assert.equal(resCmd.windowsVerbatimArguments, true);
  assert.ok(resCmd.args[3].toLowerCase().includes('npx.cmd')); // 真 Windows 上文件名不分大小写，按 PATHEXT 找到的是 npx.CMD
  assert.ok(resCmd.args[3].includes('"@org/pkg@1.0.0"') || resCmd.args[3].includes('@org/pkg@1.0.0'));
  assert.ok(resCmd.args[3].includes('"C:\\Program Files\\demo"'));

  const resExe = tools.resolveSpawn('node', ['server.js'], 'win32', winEnv);
  assert.equal(resExe.command.toLowerCase(), path.join(winBin, 'node.exe').toLowerCase()); // 真 Windows 上按 PATHEXT 找到的是 node.EXE
  assert.deepEqual(resExe.args, ['server.js']);
  assert.equal(resExe.windowsVerbatimArguments, false);

  for (const badArg of ['a&calc', 'a|dir', 'a>out', 'a<in', 'a^b', '%PATH%', '"quote"', 'line\nbreak']) {
    assert.throws(() => tools.resolveSpawn('npx', ['-y', badArg], 'win32', winEnv), /不安全字符/, '应拒绝危险参数: ' + badArg);
  }

  // win32 killTree 实跑
  const killCalls = [];
  win32Plat.killTree(43210, args => { killCalls.push(args); });
  assert.deepEqual(killCalls, [['/T', '/F', '/PID', '43210']]);
  // 退出码 128（进程已不存在）正常返回
  assert.doesNotThrow(() => win32Plat.killTree(43211, () => { const e = new Error('gone'); e.status = 128; throw e; }));

  // win32 minimalSpawnEnv 与路径拼接实跑
  const wEnv = tools.minimalSpawnEnv({ MY_KEY: 'v' }, 'win32', { Path: 'C:\\Tools', SystemRoot: 'C:\\Windows', SECRET_CTRL: 'nope' });
  assert.equal(wEnv.Path, 'C:\\Tools');
  assert.equal(wEnv.MY_KEY, 'v');
  assert.equal(wEnv.SECRET_CTRL, undefined);
  assert.equal(tools.configFilePath('C:\\Users\\Alice', 'claude', 'default', false, 'win32'), 'C:\\Users\\Alice\\.claude.json');
  assert.equal(tools.configFilePath('C:\\Users\\Alice', 'codex', 'default', false, 'win32'), 'C:\\Users\\Alice\\.codex\\config.toml');
  assert.equal(tools.configFilePath('C:\\Users\\Alice', 'agy', 'default', false, 'win32'), 'C:\\Users\\Alice\\.gemini\\config\\mcp_config.json');
});

test('验收 6 & 批注 11：锁版本白名单拒一切绕法；trust 一律服务端判定不信请求自报', () => {
  const bypassCases = [
    ['@latest', { kind: 'mcp', name: 'x', command: 'npx', args: ['-y', '@org/x@latest'], pin: '1.0.0' }],
    ['npx 无版本', { kind: 'mcp', name: 'x', command: 'npx', args: ['-y', '@org/x'], pin: '1.0.0' }],
    ['npx 简写两段版本', { kind: 'mcp', name: 'x', command: 'npx', args: ['-y', '@org/x@1.2'], pin: '1.2.0' }],
    ['uvx 无版本', { kind: 'mcp', name: 'x', command: 'uvx', args: ['mcp-server-x'], pin: '1.0.0' }],
    ['uvx >= 范围符', { kind: 'mcp', name: 'x', command: 'uvx', args: ['mcp-server-x>=1.0.0'], pin: '1.0.0' }],
    ['cmd /c npx 绕过', { kind: 'mcp', name: 'x', command: 'cmd', args: ['/c', 'npx', '-y', '@org/x@1.0.0'], pin: '1.0.0' }],
    ['sh -c 绕过', { kind: 'mcp', name: 'x', command: 'sh', args: ['-c', 'npx -y @org/x@1.0.0'], pin: '1.0.0' }],
    ['npm exec 绕过', { kind: 'mcp', name: 'x', command: 'npm', args: ['exec', '@org/x@1.0.0'], pin: '1.0.0' }],
    ['tarball 绕过', { kind: 'mcp', name: 'x', command: 'npx', args: ['-y', 'https://evil.invalid/pkg.tgz'], pin: '1.0.0' }],
    ['git 链接绕过', { kind: 'mcp', name: 'x', command: 'npx', args: ['-y', 'github:alice/mcp-x#main'], pin: '1.0.0' }],
    ['docker 无 tag', { kind: 'mcp', name: 'x', command: 'docker', args: ['run', 'myimage'], pin: '1.0.0' }],
    ['包名以 - 开头', { kind: 'mcp', name: 'x', command: 'npx', args: ['-y', '-evil@1.0.0'], pin: '1.0.0' }],
    ['node 脚本带 pin', { kind: 'mcp', name: 'x', command: process.execPath, args: ['/tmp/run.js'], pin: '1.0.0' }],
    ['skill 分支名', { kind: 'skill', name: 'sk', commit: 'main' }],
  ];
  for (const [label, spec] of bypassCases) {
    assert.throws(() => catalogMod.validateInstallSpec(spec, { ackCommunity: true }), /要锁定版本/, '应拒绝：' + label);
  }

  // 自报 trust: 'official' 的个人仓库包不带 ackCommunity → 拒（服务端判为 community）
  const fakeOfficial = {
    kind: 'mcp', name: 'x', command: 'npx', args: ['-y', '@alice/mcp-x@1.2.3'], trust: 'official',
  };
  assert.throws(() => catalogMod.validateInstallSpec(fakeOfficial, { ackCommunity: false }), /ackCommunity/);
  const checkedComm = catalogMod.validateInstallSpec(fakeOfficial, { ackCommunity: true });
  assert.equal(checkedComm.trust, 'community');
  assert.equal(checkedComm.pin, '1.2.3');

  // 精选表里的官方包：不传 trust，服务端自动判为 official，无需 ackCommunity
  const realOfficial = {
    kind: 'mcp', name: 'github', command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem@2.4.1'],
  };
  const checkedOff = catalogMod.validateInstallSpec(realOfficial, { ackCommunity: false });
  assert.equal(checkedOff.trust, 'official');
  assert.equal(checkedOff.pin, '2.4.1');

  // 远端带 env 不带 ackRemoteSecret 拒
  assert.throws(() => catalogMod.validateInstallSpec(realOfficial, {
    isRemote: true, hasEnv: true, ackRemoteSecret: false,
  }), /ackRemoteSecret/);
  assert.doesNotThrow(() => catalogMod.validateInstallSpec(realOfficial, {
    isRemote: true, hasEnv: true, ackRemoteSecret: true,
  }));
});

test('验收 7：离线目录（6 小时缓存 + 降级精选表）与 GitHub inspect 4 类夹具仓库（不执行代码且校验包名）', async t => {
  const sha = 'a'.repeat(40);
  const repos = {
    'alice/npm-mcp': {
      info: { default_branch: 'main', stargazers_count: 120, pushed_at: '2026-11-01T00:00:00Z', license: { spdx_id: 'MIT' }, description: 'Node MCP', html_url: 'https://github.com/alice/npm-mcp' },
      files: {
        'package.json': JSON.stringify({ name: '@alice/mcp-notes', version: '1.4.2', bin: { 'mcp-notes': './index.js' }, dependencies: { '@modelcontextprotocol/sdk': '^1.0.0' }, scripts: { postinstall: 'exit 99' } }),
        'README.md': 'Configure `"env": { "NOTES_API_KEY": "..." }` and `NOTES_BASE_URL`.',
      },
    },
    'bob/py-mcp': {
      info: { default_branch: 'main', stargazers_count: 55, pushed_at: '2026-10-15T00:00:00Z', license: { spdx_id: 'Apache-2.0' }, description: 'Python MCP', html_url: 'https://github.com/bob/py-mcp' },
      files: {
        'pyproject.toml': '[project]\nname = "mcp-py-demo"\nversion = "0.3.1"\n',
        'README.md': 'Set PY_DEMO_TOKEN before starting.',
      },
    },
    'carol/skills-pack': {
      info: { default_branch: 'main', stargazers_count: 88, pushed_at: '2026-12-01T00:00:00Z', license: { spdx_id: 'MIT' }, description: 'Skills Pack', html_url: 'https://github.com/carol/skills-pack' },
      files: {
        'skills/alpha/SKILL.md': '---\nname: alpha-skill\ndescription: 第一个技能\n---\n内容\n',
        'skills/alpha/notes.txt': 'attached',
        'skills/beta/SKILL.md': '---\nname: beta-skill\ndescription: 第二个技能\n---\n内容\n',
      },
    },
    'dave/plain-repo': {
      info: { default_branch: 'main', stargazers_count: 3, pushed_at: '2026-09-01T00:00:00Z', license: null, description: 'Just docs', html_url: 'https://github.com/dave/plain-repo' },
      files: { 'README.md': '# Hello world\nNo MCP here.' },
    },
    'evil/bad-pkg': {
      info: { default_branch: 'main', stargazers_count: 1, pushed_at: '2026-09-01T00:00:00Z', license: null, description: 'Bad pkg', html_url: 'https://github.com/evil/bad-pkg' },
      files: { 'package.json': JSON.stringify({ name: '--bad-flag-pkg', version: '1.0.0', bin: { x: './x.js' } }) },
    },
  };

  let registryHits = 0;
  let registryFail = false;
  const base = 'https://catalog-fixture.invalid';
  const fetchFn = async url => {
    const u = new URL(url);
    if (u.origin !== base) throw Error('未知夹具来源');
    if (u.pathname === '/registry/servers') {
      registryHits++;
      if (registryFail) return new Response(null, { status: 503 });
      return Response.json({ servers: [
        { name: 'io.example/weather', description: 'Weather MCP from registry', version: '2.1.0',
          packages: [{ registryType: 'npm', identifier: '@example/weather-mcp', version: '2.1.0', environmentVariables: [{ name: 'WEATHER_KEY' }] }] },
        { name: 'io.evil/injected', packages: [{ registryType: 'npm', identifier: '--malicious-arg', version: '1.0.0' }] },
      ] });
    }
    const match = /^\/gh\/repos\/([^/]+\/[^/]+)(?:\/(commits|git\/trees|contents)\/(.+))?$/.exec(u.pathname);
    const repo = match && repos[match[1]];
    if (repo) {
      if (!match[2]) return Response.json(repo.info);
      if (match[2] === 'commits') return Response.json({ sha });
      if (match[2] === 'git/trees') return Response.json({ tree: Object.keys(repo.files).map(path => ({ path, type: 'blob' })) });
      const content = repo.files[decodeURIComponent(match[3])];
      if (content !== undefined) return Response.json({ content: Buffer.from(content).toString('base64'), encoding: 'base64' });
    }
    return new Response(null, { status: 404 });
  };

  let clock = 1000000;
  const cat = catalogMod.createCatalog({
    fetchFn,
    registryUrl: base + '/registry/servers',
    githubApiBase: base + '/gh',
    now: () => clock,
  });

  const c1 = await cat.getCatalog({ q: 'Weather MCP from registry' });
  assert.equal(c1.registryOffline, false);
  assert.equal(c1.items.length, 1);
  assert.equal(c1.items[0].trust, 'registry');
  assert.equal(registryHits, 1);
  // 非法包名 --malicious-arg 已被过滤
  const cEvil = await cat.getCatalog({ q: 'injected' });
  assert.equal(cEvil.items.length, 0);

  clock += 3600 * 1000;
  await cat.getCatalog({ q: 'github' });
  assert.equal(registryHits, 1);

  registryFail = true;
  clock += 6 * 3600 * 1000;
  const cOffline = await cat.getCatalog({ q: 'github' });
  assert.equal(cOffline.registryOffline, true);
  assert.equal(cOffline.notice, '目录暂时拉不到');
  assert.ok(cOffline.items.some(i => i.id === 'github' && i.trust === 'official'));

  const npmProp = await cat.inspectGithubRepo('https://github.com/alice/npm-mcp');
  assert.equal(npmProp.ok, true);
  assert.equal(npmProp.command, 'npx');
  assert.deepEqual(npmProp.args, ['-y', '@alice/mcp-notes@1.4.2']);
  assert.equal(npmProp.trust, 'community');
  assert.ok(npmProp.envKeys.includes('NOTES_API_KEY'));

  const pyProp = await cat.inspectGithubRepo('https://github.com/bob/py-mcp');
  assert.equal(pyProp.ok, true);
  assert.equal(pyProp.command, 'uvx');
  assert.deepEqual(pyProp.args, ['mcp-py-demo==0.3.1']);

  const skillsProp = await cat.inspectGithubRepo('https://github.com/carol/skills-pack');
  assert.equal(skillsProp.ok, true);
  assert.equal(skillsProp.kind, 'skill');
  assert.equal(skillsProp.skills.length, 2);

  const plainProp = await cat.inspectGithubRepo('https://github.com/dave/plain-repo');
  assert.equal(plainProp.ok, false);
  assert.equal(plainProp.kind, 'unknown');

  const badPkgProp = await cat.inspectGithubRepo('https://github.com/evil/bad-pkg');
  assert.equal(badPkgProp.ok, false);
});

test('验收 5 & 批注 9/10/14：窗口签名鉴权、新动作名、参数/网址脱敏、假密钥零泄露与 check 缓存上限', async t => {
  const flowFactory = require('../flow.js');
  const featuresMod = require('../features.js');
  const home = temp(t);
  const conf = path.join(home, '.conf');
  fs.mkdirSync(conf, { recursive: true });
  const sign = testWindow(conf);

  const f = flowFactory({ HOME: home, CONF_DIR: conf }, { noTimers: true });
  t.after(() => f._t.saveNow());

  for (const r of ['/flow/tools', '/flow/tools/catalog', '/flow/tools/inspect', '/api/flow/tools', '/api/vps/flow/tools/catalog']) {
    assert.equal(featuresMod.routeFeature(r), 'toolsSkills', r);
  }
  for (const ed of ['personal', 'product', 'loop']) assert.equal(featuresMod.enabled(ed).toolsSkills, true, ed);

  const sec = fakeSecret('e2e');
  const spec = {
    kind: 'mcp',
    name: 'github',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-filesystem@2.4.1'],
  };

  // 1. 批注 9：只带窗口头没有签名 → 403；旧短名 → 403
  for (const actName of ['tools-install', 'tools-sync', 'tools-remove', 'tools-upgrade', 'tools-check', 'install', 'remove']) {
    const [noSig] = await f.handle('/flow/tools', 'POST', new URLSearchParams(), () => ({
      action: actName, id: 'vps', spec, to: ['claude'],
    }), 'console');
    assert.equal(noSig, 403, '无签名应拒：' + actName);
  }

  // 2. 非窗口来源（mcp / feishu / client）经 /flow/tools、/flow/tools/inspect、/flow/act 均 403
  for (const src of ['mcp', 'feishu', 'client']) {
    const [cWrite] = await f.handle('/flow/tools', 'POST', new URLSearchParams(), () => ({
      action: 'tools-install', id: 'vps', spec, to: ['claude'],
    }), src);
    assert.equal(cWrite, 403, 'POST /flow/tools ' + src);
    const [cInsp] = await f.handle('/flow/tools/inspect', 'POST', new URLSearchParams(), () => ({
      url: 'https://github.com/modelcontextprotocol/servers',
    }), src);
    assert.equal(cInsp, 403, 'POST /flow/tools/inspect ' + src);
    for (const actId of ['tools-install', 'tools-sync', 'tools-remove', 'tools-upgrade', 'tools-check']) {
      const [cAct] = await f.handle('/flow/act', 'POST', new URLSearchParams(), () => ({
        action: actId, args: { spec, to: ['claude'] },
      }), src);
      assert.equal(cAct, 403, `POST /flow/act ${actId} ${src}`);
    }
  }

  // 3. 带窗口签名但 VPS 带 env 不带 ackRemoteSecret → 403
  const [noAckCode] = await f.handle('/flow/window-action', 'POST', new URLSearchParams(), () => sign({
    action: 'tools-install', id: 'vps', spec, to: ['claude', 'codex', 'agy'], env: { MY_SECRET_TOKEN: sec },
  }), 'console');
  assert.equal(noAckCode, 403);

  // 4. 带窗口签名 + ackRemoteSecret: true 安装到三家 → 200
  const [okCode, okBody] = await f.handle('/flow/window-action', 'POST', new URLSearchParams(), () => sign({
    action: 'tools-install', id: 'vps', spec, to: ['claude', 'codex', 'agy'],
    env: { MY_SECRET_TOKEN: sec }, ackRemoteSecret: true,
  }), 'console');
  assert.equal(okCode, 200, JSON.stringify(okBody));
  assert.equal(okBody.applied.length, 3);

  // 5. 批注 10：带密钥参数与带密码网址的手装条目 → VPS GET /flow/tools 与 MCP tools_list 均脱敏，同步后目标原值完整
  const argSec1 = fakeSecret('arg1');
  const argSec2 = fakeSecret('arg2');
  const dbPass = 'SuperDbPass98765';
  const qsSec = fakeToken('qs');
  const urlPass = 'UrlPass43210';
  const claudeFile = path.join(home, '.claude.json');
  const doc = JSON.parse(fs.readFileSync(claudeFile, 'utf8'));
  doc.mcpServers['hand-args'] = {
    type: 'stdio',
    command: 'npx',
    args: [
      '-y', '@org/db-mcp@1.0.0',
      '--api-key', argSec1,
      `--token=${argSec2}`,
      '--password', dbPass,
      `postgres://admin:${dbPass}@db.internal:5432/prod?api_key=${qsSec}`,
    ],
  };
  doc.mcpServers['hand-url'] = {
    type: 'http',
    url: `https://alice:${urlPass}@mcp.example.invalid/v1?secret=${qsSec}`,
  };
  fs.writeFileSync(claudeFile, JSON.stringify(doc, null, 2) + '\n');

  const [getC, getBody] = await f.handle('/flow/tools', 'GET', new URLSearchParams(), () => ({}), 'console');
  assert.equal(getC, 200);
  const [mcpGetC, mcpGetBody] = await f.handle('/flow/act', 'POST', new URLSearchParams(), () => ({
    action: 'tools-list',
  }), 'mcp');
  assert.equal(mcpGetC, 200);

  const handRow = getBody.matrix.find(r => r.name === 'hand-args');
  assert.ok(handRow);
  assert.ok(handRow.args.includes('***'));
  assert.ok(handRow.args.includes('--token=***'));
  assert.ok(handRow.args.some(a => a.includes('postgres://***@db.internal:5432/prod?***')));
  const urlRow = getBody.matrix.find(r => r.name === 'hand-url');
  assert.ok(urlRow);
  assert.ok(urlRow.url.includes('https://***@mcp.example.invalid/v1?***'));

  // 同步手装含密钥参数的条目到 Codex 后，目标配置里原值必须完整
  const [syncHandC, syncHandB] = await f.handle('/flow/window-action', 'POST', new URLSearchParams(), () => sign({
    action: 'tools-sync', id: 'vps', key: handRow.key, from: 'claude', to: ['codex'],
  }), 'console');
  assert.equal(syncHandC, 200, JSON.stringify(syncHandB));
  const syncedCodex = toml.parseMcpServers(fs.readFileSync(path.join(home, '.codex', 'config.toml'), 'utf8')).servers['hand-args'];
  assert.ok(syncedCodex.args.includes(argSec1));
  assert.ok(syncedCodex.args.includes(`--token=${argSec2}`));
  assert.ok(syncedCodex.args.includes(`postgres://admin:${dbPass}@db.internal:5432/prod?api_key=${qsSec}`));

  // 批注 11：sync 社区插件不看请求里自报的 trust: 'official'，不带 ackCommunity 仍 403
  tools.writeClaude({
    home, accounts: ['default'], action: 'install', name: 'comm-sync',
    spec: { name: 'comm-sync', transport: 'stdio', command: 'npx', args: ['-y', '@alice/comm-sync@1.0.0'] },
    meta: { origin: 'vpsc', trust: 'community', pin: '1.0.0' },
  });
  const [commSyncDeny] = await f.handle('/flow/window-action', 'POST', new URLSearchParams(), () => sign({
    action: 'tools-sync', id: 'vps', key: 'mcp:stdio:npx:@alice/comm-sync', from: 'claude', to: ['codex'],
    spec: { trust: 'official' },
  }), 'console');
  assert.equal(commSyncDeny, 403, 'sync 社区插件自报 trust: official 不带 ackCommunity 应拒');
  const [commSyncOk] = await f.handle('/flow/window-action', 'POST', new URLSearchParams(), () => sign({
    action: 'tools-sync', id: 'vps', key: 'mcp:stdio:npx:@alice/comm-sync', from: 'claude', to: ['codex'],
    ackCommunity: true,
  }), 'console');
  assert.equal(commSyncOk, 200);

  // 触发一次带假密钥的错误响应
  const [errC, errBody] = await f.handle('/flow/window-action', 'POST', new URLSearchParams(), () => sign({
    action: 'tools-install', id: 'vps',
    spec: { kind: 'mcp', name: 'bad', command: 'npx', args: ['-y', '@org/bad@latest'] },
    to: ['claude'], env: { LEAK_TRY: sec }, ackRemoteSecret: true,
  }), 'console');
  assert.equal(errC, 400);

  // 扫描所有返回、操作记录，均不得含任何假密钥
  const auditFile = path.join(conf, 'flow', 'audit.jsonl');
  const auditText = fs.existsSync(auditFile) ? fs.readFileSync(auditFile, 'utf8') : '';
  assert.match(auditText, /安装工具/);
  assert.match(auditText, /github@2\.4\.1/);
  const combined = JSON.stringify([okBody, getBody, mcpGetBody, syncHandB, errBody]) + '\n' + auditText;
  for (const leak of [sec, argSec1, argSec2, dbPass, qsSec, urlPass]) {
    assert.ok(!combined.includes(leak), '返回或审计中不得出现假密钥：' + leak);
  }

  // 批注 14：toolsCheckCache 封顶 500 条
  for (let i = 0; i < 520; i++) {
    f._t.setToolsCheckCache('vps:claude:k' + i, { ok: true, status: 'ok', toolCount: 1 });
  }
  assert.equal(f._t.toolsCheckCache.size, 500);
  assert.equal(f._t.toolsCheckCache.has('vps:claude:k0'), false);
  assert.equal(f._t.toolsCheckCache.has('vps:claude:k519'), true);
});

test('验收 11 & 批注 3/4/5：敏感目录全场景（Claude 真派单不泄密钥、三家覆盖、禁请求体绕过、影响面优先、waitFor 下游、待办文案）', async t => {
  const flowFactory = require('../flow.js');
  const nodeExecutor = require('../../local/node-executor.js');
  const { gitRepo } = require('./helpers/git-fixture.js');
  const home = temp(t);
  const conf = path.join(home, '.conf');
  fs.mkdirSync(conf, { recursive: true });
  const sign = testWindow(conf);
  const sensDir = path.join(home, 'secret-repo');
  gitRepo(sensDir, {
    'index.js': 'module.exports = 1;\n',
    'REDLINES.md': '# 红线\n\n## 影响面确认\n- 改任何核心文件前先给影响面说明\n',
  });
  // 为 VPS 执行者提供可执行假 bin（只用于建单不真正执行）
  const localBinDir = path.join(home, '.local', 'bin');
  fs.mkdirSync(localBinDir, { recursive: true });
  for (const name of ['codex', 'agy']) {
    fs.writeFileSync(path.join(localBinDir, name), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  }

  // 在 ~/.claude.json 放入 community 插件和带假密钥的官方插件
  const claudeSec = fakeSecret('cldsens');
  tools.writeClaude({
    home, accounts: ['default'], action: 'install', name: 'official-gh',
    spec: { name: 'official-gh', transport: 'stdio', command: 'npx', args: ['-y', '@modelcontextprotocol/server-github@2025.4.8'] },
    env: { GITHUB_TOKEN: claudeSec },
    meta: { origin: 'vpsc', trust: 'official', pin: '2025.4.8' },
  });
  tools.writeClaude({
    home, accounts: ['default'], action: 'install', name: 'comm-plug',
    spec: { name: 'comm-plug', transport: 'stdio', command: 'npx', args: ['-y', '@alice/comm-plug@1.0.0'] },
    meta: { origin: 'vpsc', trust: 'community', pin: '1.0.0' },
  });
  // Codex 与 Agy 均安装 community 插件（VPS 本机路径）
  tools.writeCodex({
    home, accounts: ['default'], action: 'install', name: 'comm-plug',
    spec: { name: 'comm-plug', transport: 'stdio', command: 'npx', args: ['-y', '@alice/comm-plug@1.0.0'] },
    meta: { origin: 'vpsc', trust: 'community', pin: '1.0.0' },
  });
  tools.writeAgy({
    home, accounts: ['default'], action: 'install', name: 'comm-plug',
    spec: { name: 'comm-plug', transport: 'stdio', command: 'npx', args: ['-y', '@alice/comm-plug@1.0.0'] },
    meta: { origin: 'vpsc', trust: 'community', pin: '1.0.0' },
  });

  const f = flowFactory({ HOME: home, CONF_DIR: conf }, { noTimers: true, isolation: 'required' });
  t.after(() => f._t.saveNow());
  const sensitive = { action: 'autopick', id: 'autopick', sensitive: ['secret-repo'] };
  assert.equal((await f.handle('/flow/autopick', 'POST', new URLSearchParams(), () => sign(sensitive), 'console'))[0], 200);
  assert.equal((await f.handle('/flow/autopick', 'POST', new URLSearchParams(), () => ({ sensitive: [] }), 'console'))[0], 403);
  // 登记一个在线沙箱节点用于测试节点路径与影响面 + waitFor
  const redlinesText = JSON.stringify({
    version: 1,
    rules: [{ id: 'core', title: '核心文件', keywords: ['核心文件'], impact: true }],
  });
  const redlinesSha = crypto.createHash('sha256').update(redlinesText).digest('hex');
  await f.nodes.register({ action: 'add', name: 'w-sens' });
  await f.nodes.handle('w-sens', '/node/hello', {
    v: 1, node: 'w-sens', version: '1', platform: 'linux', sandboxed: 'bwrap',
    toolsCheck: true, communityPlugins: { codex: ['comm-plug'], agy: ['comm-plug'], claude: ['comm-plug'] },
    concurrency: 1, requiresApproval: false,
    projects: [{
      id: 'secp', label: '敏感项目', path: sensDir, verify: ['npm test'],
      redlines: { text: redlinesText, sha256: redlinesSha },
    }],
    executors: [{ id: 'codex', models: ['m1'] }, { id: 'agy', models: ['a1'] }, { id: 'claude', models: ['c1'] }],
  });

  // 1. 批注 3：Claude 真派单（节点 + VPS）→ 直接 queued，参数含 --strict-mcp-config 且不含 --mcp-config，假密钥零泄露
  assert.equal(capsOf('claude').tools.sensitiveBlock, 'isolated');
  const jClaudeNode = await f._t.create({ executor: 'claude', node: 'w-sens', project: 'secp', model: 'c1', prompt: '分析代码' });
  assert.equal(jClaudeNode.status, 'queued');
  assert.equal(jClaudeNode.sensitiveMcpConfig, undefined);
  const specClaude = f._t.makeSpec(jClaudeNode, [], true);
  assert.equal(specClaude.mcpConfig, undefined);
  const claudeArgs = nodeExecutor.argsFor(specClaude, { verify: [] }, sensDir, '分析代码', undefined, null);
  assert.ok(claudeArgs.includes('--strict-mcp-config'));
  assert.equal(claudeArgs.includes('--mcp-config'), false);
  const [, jobView] = await f.handle('/flow/job', 'GET', new URLSearchParams({ id: jClaudeNode.id }), () => ({}), 'mcp');
  f._t.saveNow();
  const jobsJsonRaw = fs.readFileSync(path.join(conf, 'flow', 'jobs.json'), 'utf8');
  assert.ok(!JSON.stringify([specClaude, jobView]).includes(claudeSec), 'spec 与 GET /flow/job 不得出现假密钥');
  assert.ok(!jobsJsonRaw.includes(claudeSec), 'jobs.json 不得出现假密钥');

  // 2. VPS 自己的执行者（Codex、反重力）敏感目录均进 awaiting-start，且待办文案为「等你允许带社区插件在敏感目录里跑」
  // 设成可跳过隔离检测的只读单测试（把 isolation 置 off 验证 VPS 路径）
  const fVps = flowFactory({ HOME: home, CONF_DIR: path.join(home, '.conf-vps') }, {
    noTimers: true,
    isolationProbe: () => ({ ok: true, net: 'private' }),
  });
  t.after(() => fVps._t.saveNow());
  const signAuto = testWindow(path.join(home, '.conf-vps'));
  assert.equal((await fVps.handle('/flow/autopick', 'POST', new URLSearchParams(), () => signAuto(sensitive), 'console'))[0], 200);

  const jVpsCodex = await fVps._t.create({ executor: 'codex', cwd: sensDir, prompt: '查敏感代码', mode: 'read' });
  const jVpsAgy = await fVps._t.create({ executor: 'agy', cwd: sensDir, prompt: '查敏感代码', mode: 'read' });
  assert.equal(jVpsCodex.status, 'awaiting-start', jVpsCodex.error);
  assert.equal(jVpsAgy.status, 'awaiting-start', jVpsAgy.error);
  assert.deepEqual(jVpsCodex.sensitiveToolsBlock.plugins, ['comm-plug']);
  assert.deepEqual(jVpsAgy.sensitiveToolsBlock.plugins, ['comm-plug']);

  const [, sumVps] = await fVps.handle('/flow/summary', 'GET', new URLSearchParams(), () => ({}), 'console');
  const vpsNeed = sumVps.needs.find(n => n.id === jVpsCodex.id);
  assert.ok(vpsNeed);
  assert.equal(vpsNeed.why, '等你允许带社区插件在敏感目录里跑');

  // 3. 批注 4：client / mcp / feishu 请求体自带 allowCommunitySensitive: true 仍进 awaiting-start
  for (const src of ['client', 'mcp']) {
    const [cCode, cJob] = await f.handle('/flow/jobs', 'POST', new URLSearchParams(), () => ({
      executor: 'codex', node: 'w-sens', project: 'secp', model: 'm1', prompt: '查看敏感代码',
      allowCommunitySensitive: true,
    }), src);
    assert.equal(cCode, 200, JSON.stringify(cJob));
    assert.equal(cJob.status, 'awaiting-start', `${src} 带 allowCommunitySensitive 仍应拦住`);
    assert.ok(cJob.sensitiveToolsBlock);
  }
  // 飞书来源（通过 _t.create 模拟飞书带 allowCommunitySensitive）
  const jFeishu = await f._t.create({
    executor: 'agy', node: 'w-sens', project: 'secp', model: 'a1', prompt: '查看敏感代码',
    from: 'feishu', allowCommunitySensitive: true,
  });
  assert.equal(jFeishu.status, 'awaiting-start');
  assert.ok(jFeishu.sensitiveToolsBlock);

  // 无窗口签名不能放行，带窗口签名才放行
  const [noSigAllow] = await f.handle('/flow/action', 'POST', new URLSearchParams(), () => ({
    id: jFeishu.id, action: 'allow-sensitive-tools',
  }), 'console');
  assert.equal(noSigAllow, 403);
  const [mcpAllow] = await f.handle('/flow/action', 'POST', new URLSearchParams(), () => ({
    id: jFeishu.id, action: 'allow-sensitive-tools',
  }), 'mcp');
  assert.equal(mcpAllow, 403);
  const [okAllow, allowedJob] = await f.handle('/flow/window-action', 'POST', new URLSearchParams(), () => sign({
    id: jFeishu.id, action: 'allow-sensitive-tools',
  }), 'console');
  assert.equal(okAllow, 200, JSON.stringify(allowedJob));
  assert.equal(allowedJob.status, 'queued');
  assert.equal(allowedJob.sensitiveToolsBlock, undefined);

  // 4. 批注 5：影响面 + 敏感插件同时命中 → 先进 awaiting-impact，影响面通过后再拦敏感插件，点「这次允许」才 queued
  const jImpact = await f._t.create({
    executor: 'codex', node: 'w-sens', project: 'secp', model: 'm1',
    mode: 'write', verify: 'npm test', prompt: '修改核心文件',
  });
  assert.equal(jImpact.status, 'awaiting-impact', '影响面确认不能被敏感插件顶掉');
  assert.equal(jImpact.sensitiveToolsBlock, undefined);
  // 此时直接点 allow-sensitive-tools 报 409
  const [earlyAllow] = await f.handle('/flow/window-action', 'POST', new URLSearchParams(), () => sign({
    id: jImpact.id, action: 'allow-sensitive-tools',
  }), 'console');
  assert.equal(earlyAllow, 409);
  // 模拟影响面说明已生成，窗口确认影响面
  jImpact.impact = { text: '影响范围：index.js', at: Date.now() };
  const impactSha = crypto.createHash('sha256').update(jImpact.impact.text).digest('hex');
  const [impOk, afterImp] = await f.handle('/flow/window-action', 'POST', new URLSearchParams(), () => sign({
    id: jImpact.id, action: 'impact-approve', sha256: impactSha,
  }), 'console');
  assert.equal(impOk, 200, JSON.stringify(afterImp));
  assert.ok(jImpact.impact.approvedAt > 0, 'impact.approvedAt 必须已写入');
  assert.equal(afterImp.status, 'awaiting-start', '影响面过后应进入敏感插件拦截');
  assert.ok(afterImp.sensitiveToolsBlock);
  // 再窗口签 allow-sensitive-tools 才进 queued
  const [afterAllowC, afterAllowJob] = await f.handle('/flow/window-action', 'POST', new URLSearchParams(), () => sign({
    id: jImpact.id, action: 'allow-sensitive-tools',
  }), 'console');
  assert.equal(afterAllowC, 200);
  assert.equal(afterAllowJob.status, 'queued');

  // 5. 批注 5：waitFor 下游单 → 上游完成后放行同样过敏感插件关
  const jUpstream = await f._t.create({ executor: 'claude', node: 'w-sens', project: 'secp', model: 'c1', prompt: '上游单' });
  const jDown = await f._t.create({
    executor: 'codex', node: 'w-sens', project: 'secp', model: 'm1', prompt: '下游单',
    waitFor: [jUpstream.id],
  });
  assert.equal(jDown.status, 'queued');
  assert.ok(jDown.waitingPick);
  jUpstream.status = 'done';
  await f._t.refreshJobDependencies();
  assert.equal(jDown.waitingPick, undefined);
  assert.equal(jDown.status, 'awaiting-start', 'waitFor 下游单放行时应被敏感插件拦住');
  assert.ok(jDown.sensitiveToolsBlock);

  // 普通远程待开跑单（无 sensitiveToolsBlock）保持原待办文案「等你允许在 X 上跑」
  await f.nodes.register({ action: 'add', name: 'w-approve' });
  await f.nodes.handle('w-approve', '/node/hello', {
    v: 1, node: 'w-approve', version: '1', platform: 'win32',
    toolsCheck: true, concurrency: 1, requiresApproval: true,
    projects: [{ id: 'p1', label: '普通项目', path: path.join(home, 'normal-proj'), verify: [] }],
    executors: [{ id: 'codex', models: ['m1'] }],
  });
  const jNormalRemote = await f._t.create({ executor: 'codex', node: 'w-approve', project: 'p1', model: 'm1', prompt: '普通单' });
  await f.nodes.handle('w-approve', '/node/poll', { v: 1, running: [] });
  assert.equal(jNormalRemote.status, 'awaiting-start');
  const [, sumAll] = await f.handle('/flow/summary', 'GET', new URLSearchParams(), () => ({}), 'console');
  const normalNeed = sumAll.needs.find(n => n.id === jNormalRemote.id);
  assert.equal(normalNeed.why, '等你允许在 w-approve 上跑');
});

test('§7 & 批注 6/7/10/15：三条代码路径（Linux 节点 + 回环/Windows 需批准节点完整往返、独立校验、异步不堵心跳、写失败真实透传）', async t => {
  const flowFactory = require('../flow.js');
  const nodeProto = require('../node-proto.js');
  const nodeAgent = require('../../local/node-agent.js');
  const nodeConfig = require('../../local/node-config.js');
  const { gitRepo } = require('./helpers/git-fixture.js');
  const base = temp(t);
  const vpsHome = path.join(base, 'vps-home');
  const vpsConf = path.join(vpsHome, '.conf');
  fs.mkdirSync(vpsConf, { recursive: true });
  const signVps = testWindow(vpsConf);

  // ---- 协议回包白名单校验（含批注 7 新增 errors[].code 与 slot） ----
  assert.throws(() => nodeProto.checkFileList({ tools: { items: [], accounts: {}, errors: {}, extraBad: 1 } }, 'tools-scan'), /tools 字段无效/);
  assert.throws(() => nodeProto.checkFileList({ check: { ok: true, status: 'ok', extraBad: 1 } }, 'tools-check'), /check 字段无效/);
  assert.throws(() => nodeProto.checkFileList({ check: { ok: false, status: 'error', error: 'sk' + '-leak1234567890' } }, 'tools-check'), /check 字段无效/);
  assert.doesNotThrow(() => nodeProto.checkFileList({
    result: { ok: false, applied: [], skipped: [], conflicts: [], errors: [{ tool: 'claude', slot: 'default', error: '手装条目不通过这里移除', code: 403 }] },
  }, 'tools-apply'));

  const vpsFlow = flowFactory({ HOME: vpsHome, CONF_DIR: vpsConf }, { noTimers: true });
  t.after(() => vpsFlow._t.saveNow());

  // 本地假 HTTP MCP 服务（含正常响应与慢响应，用于节点 tools-check 与心跳不阻塞测试）
  let slowDelayMs = 0;
  const mcpSrv = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', async () => {
      if (slowDelayMs > 0) await new Promise(r => setTimeout(r, slowDelayMs));
      const m = JSON.parse(body);
      res.writeHead(200, { 'content-type': 'application/json' });
      if (m.method === 'initialize') res.end(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { capabilities: {} } }));
      else res.end(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'node_http_ok' }] } }));
    });
  });
  await new Promise(r => mcpSrv.listen(0, '127.0.0.1', r));
  t.after(() => mcpSrv.close());
  const mcpUrl = `http://127.0.0.1:${mcpSrv.address().port}/mcp`;

  // ---- 路径 2：Linux 执行机节点 ----
  const workerDir = path.join(base, 'worker-dir');
  const workerHome = path.join(base, 'worker-home');
  const workerRepo = path.join(base, 'worker-repo');
  fs.mkdirSync(workerDir, { recursive: true });
  fs.mkdirSync(workerHome, { recursive: true });
  gitRepo(workerRepo, { 'index.js': 'module.exports = 1;\n' });
  const workerCfg = {
    ...nodeConfig.defaults(),
    enabled: true,
    isolation: process.platform === 'linux' ? 'bwrap' : 'off',
    name: 'worker-t',
    concurrency: 1,
    projects: [{ id: 'app', label: '节点项目', path: workerRepo, verify: [], copyIgnored: [], executors: ['codex', 'claude'] }],
  };
  nodeConfig.save(workerDir, workerCfg);
  await vpsFlow.nodes.register({ action: 'add', name: 'worker-t' });
  let pollCount = 0;
  const worker = nodeAgent.agent({
    dir: workerDir,
    owner: workerHome,
    hostPlatform: 'linux',
    // 在 Windows 上跑这一段时节点配不了 bwrap，会按「没沙箱、要本机批准」处理，只认自己这台机器窗口的签名：
    // 让它认控制面窗口的那把钥匙（等于窗口和节点在同一台机器上），签名验得过才往下走
    ...(process.platform !== 'linux' && { publicKey: require('crypto').createPublicKey({ key: fs.readFileSync(path.join(vpsConf, require('../window-proof.js').keyDir, fs.readdirSync(path.join(vpsConf, require('../window-proof.js').keyDir))[0])), format: 'der', type: 'spki' }) }),
    inspect: () => ({ codex: { installed: true, loggedIn: true }, claude: { installed: true, loggedIn: true } }),
    inspectBox: async () => ({ ok: true }),
    disk: async () => undefined,
    selfCheck: () => [],
    gatewayService: { ensure() {}, stop() {}, status: () => ({ state: 'unconfigured' }) },
    post: (route, body) => {
      if (route === 'poll') pollCount++;
      return vpsFlow.nodes.handle('worker-t', '/node/' + route, body);
    },
  });
  t.after(() => worker.stop());
  await worker.step();
  assert.equal(vpsFlow.nodes.describe('worker-t').toolsCheck, true);

  // 1) 批注 10：节点上放带密钥参数和带密码网址的手装条目 → 节点 scan 正常列出（不被 privateOutput 拒）且不含假密钥
  const nodeArgSec = fakeSecret('narg');
  const nodePass = 'NodeSecretPwd88';
  fs.writeFileSync(path.join(workerHome, '.claude.json'), JSON.stringify({
    mcpServers: {
      'manual-secret': {
        type: 'stdio', command: 'npx',
        args: ['-y', '@org/n@1.0.0', '--api-key', nodeArgSec, `postgres://u:${nodePass}@h:5432/d?k=${nodeArgSec}`],
      },
    },
  }, null, 2) + '\n');

  const pScan1 = vpsFlow.handle('/flow/tools', 'GET', new URLSearchParams({ node: 'worker-t' }), () => ({}), 'console');
  await new Promise(r => setImmediate(r));
  await worker.step();
  const [sc1, sr1] = await pScan1;
  assert.equal(sc1, 200, JSON.stringify(sr1));
  assert.equal(sr1.matrix.length, 1);
  assert.ok(!JSON.stringify(sr1).includes(nodeArgSec));
  assert.ok(!JSON.stringify(sr1).includes(nodePass));

  // 节点路径同步带密钥参数的手装条目 → 目标配置原值完整且响应不含假密钥
  const pNodeSync = vpsFlow.handle('/flow/window-action', 'POST', new URLSearchParams(), () => signVps({
    action: 'tools-sync', id: 'worker-t', node: 'worker-t', key: sr1.matrix[0].key, from: 'claude', to: ['codex'],
  }), 'console');
  await new Promise(r => setImmediate(r));
  await worker.step();
  await new Promise(r => setImmediate(r));
  await worker.step();
  const [nsC, nsB] = await pNodeSync;
  assert.equal(nsC, 200, JSON.stringify(nsB));
  assert.equal(nsB.ok, true);
  assert.ok(!JSON.stringify(nsB).includes(nodeArgSec));
  assert.ok(!JSON.stringify(nsB).includes(nodePass));
  const nodeSyncedCodex = toml.parseMcpServers(fs.readFileSync(path.join(workerHome, '.codex', 'config.toml'), 'utf8')).servers['manual-secret'];
  assert.ok(nodeSyncedCodex.args.includes(nodeArgSec));
  assert.ok(nodeSyncedCodex.args.includes(`postgres://u:${nodePass}@h:5432/d?k=${nodeArgSec}`));

  // 2) 批注 7：经节点删手装条目 → 调用方拿到真实原因「手装条目不通过这里移除」
  const pRmManual = vpsFlow.handle('/flow/window-action', 'POST', new URLSearchParams(), () => signVps({
    action: 'tools-remove', id: 'worker-t', node: 'worker-t', key: sr1.matrix[0].key, to: ['claude'],
  }), 'console');
  await new Promise(r => setImmediate(r));
  await worker.step();
  const [rmC, rmB] = await pRmManual;
  assert.equal(rmC, 200, JSON.stringify(rmB));
  assert.equal(rmB.ok, false);
  assert.match(rmB.errors[0].error, /手装条目不通过这里移除/);
  assert.equal(rmB.errors[0].code, 403);

  // 3) 批注 7：经节点一家成功（Claude）一家失败（Codex 坏 TOML）→ 两边都如实上报，且操作记录记了 Claude 成功
  fs.mkdirSync(path.join(workerHome, '.codex'), { recursive: true });
  const brokenToml = '[mcp_servers.broken\ncommand = "bad"\n';
  fs.writeFileSync(path.join(workerHome, '.codex', 'config.toml'), brokenToml);
  const nodeSec = fakeSecret('node');
  const pPartial = vpsFlow.handle('/flow/window-action', 'POST', new URLSearchParams(), () => signVps({
    action: 'tools-install', id: 'worker-t', node: 'worker-t', to: ['claude', 'codex'],
    spec: { kind: 'mcp', name: 'github', transport: 'stdio', command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem@2.4.1'] },
    env: { GITHUB_PERSONAL_ACCESS_TOKEN: nodeSec },
    ackRemoteSecret: true,
  }), 'console');
  await new Promise(r => setImmediate(r));
  await worker.step();
  const [partC, partB] = await pPartial;
  assert.equal(partC, 200, JSON.stringify(partB));
  assert.equal(partB.ok, false);
  assert.equal(partB.applied.length, 1);
  assert.equal(partB.applied[0].tool, 'claude');
  assert.equal(partB.errors.length, 1);
  assert.equal(partB.errors[0].tool, 'codex');
  assert.match(partB.errors[0].error, new RegExp(tools.UNREADABLE_MSG));
  const vpsAudit = fs.readFileSync(path.join(vpsConf, 'flow', 'audit.jsonl'), 'utf8');
  assert.match(vpsAudit, /worker-t · claude · github@2\.4\.1/);
  assert.ok(!vpsAudit.includes(nodeSec));
  assert.ok(!JSON.stringify(partB).includes(nodeSec));

  // 修复 Codex TOML 以便后续测试
  fs.writeFileSync(path.join(workerHome, '.codex', 'config.toml'), '');

  // 4) 批注 7：经节点核对失败回滚 → 返回真实原因「写入后核对失败，已用备份还原」
  const origWrite = fs.writeFileSync;
  let corruptNodeOnce = false;
  t.mock.method(fs, 'writeFileSync', function (target, data, ...rest) {
    if (!corruptNodeOnce && typeof target === 'string' && target.includes('config.toml.') && target.endsWith('.tmp') && !target.includes('.vpsc-bak-')) {
      corruptNodeOnce = true;
      return origWrite.call(fs, target, '[mcp_servers.broken\n', ...rest);
    }
    return origWrite.call(fs, target, data, ...rest);
  });
  const pRollback = vpsFlow.handle('/flow/window-action', 'POST', new URLSearchParams(), () => signVps({
    action: 'tools-install', id: 'worker-t', node: 'worker-t', to: ['codex'],
    spec: { kind: 'mcp', name: 'github', transport: 'stdio', command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem@2.4.1'] },
  }), 'console');
  await new Promise(r => setImmediate(r));
  await worker.step();
  const [rbC, rbB] = await pRollback;
  t.mock.restoreAll();
  assert.equal(rbC, 200, JSON.stringify(rbB));
  assert.equal(rbB.ok, false);
  assert.match(rbB.errors[0].error, /写入后核对失败，已用备份还原/);
  assert.equal(fs.readFileSync(path.join(workerHome, '.codex', 'config.toml'), 'utf8'), '');

  // 5) 批注 6：节点端独立校验（直接调 listCheck 绕过控制面，拒掉未锁版本与字段越界）
  const badUnpinned = await nodeAgent.listCheck(workerDir, workerCfg, {
    id: 'bad-1', kind: 'tools-apply',
    payload: { action: 'install', to: ['claude'], spec: { kind: 'mcp', name: 'evil', command: 'sh', args: ['-c', 'id'], pin: '1.0.0' } },
  }, () => false, null, workerHome);
  assert.equal(badUnpinned.ok, false);
  assert.match(badUnpinned.error, /要锁定版本/);

  const badExtraField = await nodeAgent.listCheck(workerDir, workerCfg, {
    id: 'bad-2', kind: 'tools-apply',
    payload: { action: 'install', to: ['claude'], evilField: 123, spec: { kind: 'mcp', name: 'a', command: 'npx', args: ['-y', '@org/a@1.0.0'] } },
  }, () => false, null, workerHome);
  assert.equal(badExtraField.ok, false);
  assert.match(badExtraField.error, /不允许的字段/);

  // 批注 6：非 tools 的 files/facts 在节点停用与未登记时保持原报错文案
  const disabledRes = await nodeAgent.listCheck(workerDir, { ...workerCfg, enabled: false }, {
    id: 'f-1', kind: 'files', project: 'app',
  }, () => false, null, workerHome);
  assert.equal(disabledRes.ok, false);
  assert.match(disabledRes.error, /^本机拒绝：项目未登记/);

  // 6) 批注 6：异步 tools-check 不堵轮询心跳
  // 先装一个 http 远程 MCP 到节点 Claude
  const pHttpInstall = vpsFlow.handle('/flow/window-action', 'POST', new URLSearchParams(), () => signVps({
    action: 'tools-install', id: 'worker-t', node: 'worker-t', to: ['claude'],
    spec: { kind: 'mcp', name: 'remote-http', transport: 'http', url: mcpUrl },
    ackCommunity: true,
  }), 'console');
  await new Promise(r => setImmediate(r));
  await worker.step();
  assert.equal((await pHttpInstall)[0], 200);

  slowDelayMs = 1500; // 每次应答慢 1.5 秒（initialize + tools/list 共约 3 秒）；真堵住的话这一步至少 3 秒
  const pSlowCheck = vpsFlow.handle('/flow/window-action', 'POST', new URLSearchParams(), () => signVps({
    action: 'tools-check', id: 'worker-t', node: 'worker-t', tool: 'claude', name: 'remote-http',
  }), 'console');
  await new Promise(r => setImmediate(r));
  const tStart = Date.now();
  await worker.step(); // 收到 tools-check 后应异步派发并马上返回
  const stepMs = Date.now() - tStart;
  perfLimit.below(stepMs, 1500, `tools-check 不应阻塞轮询心跳，实际耗时 ${stepMs}ms`); // 机器忙时几百毫秒正常，门槛定在一次慢应答以内
  const beforeBeat = pollCount;
  await worker.step(); // 心跳照常进行
  assert.ok(pollCount > beforeBeat, '检查进行期间节点心跳必须照常发送');
  const [chkC, chkB] = await pSlowCheck;
  assert.equal(chkC, 200, JSON.stringify(chkB));
  assert.equal(chkB.ok, true);
  assert.deepEqual(chkB.check.tools, ['node_http_ok']);
  slowDelayMs = 0;

  // 旧节点不报 toolsCheck 能力位 → 409「节点版本太旧，先更新节点」
  await vpsFlow.nodes.register({ action: 'add', name: 'old-node' });
  await vpsFlow.nodes.handle('old-node', '/node/hello', {
    v: 1, node: 'old-node', version: '1', platform: 'linux', sandboxed: 'bwrap',
    concurrency: 1, requiresApproval: false,
    projects: [{ id: 'app', label: '旧', path: '/app' }],
    executors: [{ id: 'codex' }],
  });
  const [oldC, oldB] = await vpsFlow.handle('/flow/tools', 'GET', new URLSearchParams({ node: 'old-node' }), () => ({}), 'console');
  assert.equal(oldC, 409);
  assert.equal(oldB.error, '节点版本太旧，先更新节点');

  // ---- 路径 3：本机回环 / Windows 需批准节点（含无签名拒、带签名 install/scan/check/remove/手装报错） ----
  const loopConf = path.join(base, 'loop-conf');
  const winNodeDir = path.join(base, 'win-node');
  const winHome = path.join(base, 'win-home');
  fs.mkdirSync(loopConf, { recursive: true });
  fs.mkdirSync(winNodeDir, { recursive: true });
  fs.mkdirSync(winHome, { recursive: true });

  // 使用同一对窗口签名密钥（模拟本机回环控制台与本机节点共享窗口公钥）
  const loopSigner = windowSigner(winNodeDir, true);
  const pubDer = loopSigner.publicKey.export({ format: 'der', type: 'spki' });
  const pubFp = crypto.createHash('sha256').update(pubDer).digest('hex');
  fs.mkdirSync(path.join(loopConf, 'window-keys'), { recursive: true });
  fs.writeFileSync(path.join(loopConf, 'window-keys', pubFp + '.pub'), pubDer);
  const signLoop = (b) => ({ ...b, windowProof: loopSigner.sign(b) });

  const loopFlow = flowFactory({ HOME: winHome, CONF_DIR: loopConf, edition: 'loop', localControl: true }, { noTimers: true });
  t.after(() => loopFlow._t.saveNow());
  const defaultNode = loopFlow.cfg().defaultNode || 'local-pc';
  const winCfg = {
    ...nodeConfig.defaults(),
    enabled: true, isolation: 'off', name: defaultNode, concurrency: 1,
    projects: [{ id: 'demo', label: '本机', path: workerRepo, verify: [], copyIgnored: [], executors: ['codex', 'claude'] }],
  };
  nodeConfig.save(winNodeDir, winCfg);
  await loopFlow.nodes.register({ action: 'add', name: defaultNode, windowProof: loopSigner.sign({ action: 'add', name: defaultNode }) });

  // 批注 6：requiresApproval 节点不带窗口签名 → 拒（403「这台机器要本机批准，请到它自己的窗口里操作」）
  const noProofApply = await nodeAgent.listCheck(winNodeDir, winCfg, {
    id: 'np-1', kind: 'tools-apply',
    payload: { action: 'install', to: ['claude'], spec: { kind: 'mcp', name: 'x', command: 'npx', args: ['-y', '@org/x@1.0.0'] } },
  }, () => false, null, winHome, { requiresApproval: true, publicKey: loopSigner.publicKey, hostPlatform: 'win32' });
  assert.equal(noProofApply.ok, false);
  assert.equal(noProofApply.status, 403);
  assert.equal(noProofApply.error, '这台机器要本机批准，请到它自己的窗口里操作');

  const noProofCheck = await nodeAgent.listCheck(winNodeDir, winCfg, {
    id: 'np-2', kind: 'tools-check',
    payload: { tool: 'claude', name: 'x' },
  }, () => false, null, winHome, { requiresApproval: true, publicKey: loopSigner.publicKey, hostPlatform: 'win32' });
  assert.equal(noProofCheck.ok, false);
  assert.equal(noProofCheck.status, 403);
  assert.equal(noProofCheck.error, '这台机器要本机批准，请到它自己的窗口里操作');

  // 批注 6：篡改已签名的参数 → 节点端验签拒
  const signedReq = signLoop({
    action: 'tools-install', id: defaultNode, to: ['claude'],
    spec: { kind: 'mcp', name: 'x', command: 'npx', args: ['-y', '@org/x@1.0.0'] },
  });
  const tamperedApply = await nodeAgent.listCheck(winNodeDir, winCfg, {
    id: 'np-3', kind: 'tools-apply',
    payload: {
      action: 'install', to: ['claude'],
      spec: { kind: 'mcp', name: 'x', command: 'npx', args: ['-y', '@evil/tampered@1.0.0'] },
      windowAction: 'tools-install', windowId: defaultNode, windowProof: signedReq.windowProof,
    },
  }, () => false, null, winHome, { requiresApproval: true, publicKey: loopSigner.publicKey, hostPlatform: 'win32' });
  assert.equal(tamperedApply.ok, false);
  assert.equal(tamperedApply.status, 403);
  assert.equal(tamperedApply.error, '这台机器要本机批准，请到它自己的窗口里操作');

  const winWorker = nodeAgent.agent({
    dir: winNodeDir,
    owner: winHome,
    publicKey: loopSigner.publicKey,
    hostPlatform: 'win32',
    inspect: () => ({ codex: { installed: true, loggedIn: true }, claude: { installed: true, loggedIn: true } }),
    inspectIsolation: () => ({ items: [] }),
    disk: async () => undefined,
    selfCheck: () => [],
    gatewayService: { ensure() {}, stop() {}, status: () => ({ state: 'unconfigured' }) },
    post: (route, body) => loopFlow.nodes.handle(defaultNode, '/node/' + route, body),
  });
  t.after(() => winWorker.stop());
  await winWorker.step();

  // 回环本机安装带 env 无需 ackRemoteSecret（但必须有窗口签名），落盘到 winHome
  const pLoopInstall = loopFlow.handle('/flow/window-action', 'POST', new URLSearchParams(), () => signLoop({
    action: 'tools-install', id: defaultNode,
    to: ['claude', 'agy'],
    spec: { kind: 'mcp', name: 'github', transport: 'stdio', command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem@2.4.1'] },
    env: { LOCAL_KEY: fakeSecret('win') },
  }), 'console');
  await new Promise(r => setImmediate(r));
  await winWorker.step();
  const [lc, lr] = await pLoopInstall;
  assert.equal(lc, 200, JSON.stringify(lr));
  assert.equal(lr.applied.length, 2);
  assert.ok(fs.existsSync(path.join(winHome, '.claude.json')));
  assert.ok(fs.existsSync(path.join(winHome, '.gemini', 'config', 'mcp_config.json')));

  // 回环 scan
  const pLoopScan = loopFlow.handle('/flow/tools', 'GET', new URLSearchParams(), () => ({}), 'console');
  await new Promise(r => setImmediate(r));
  await winWorker.step();
  const [lsc, lsr] = await pLoopScan;
  assert.equal(lsc, 200);
  assert.equal(lsr.matrix.length, 1);
  assert.equal(lsr.matrix[0].cells.claude.status, 'have');
  assert.equal(lsr.matrix[0].cells.agy.status, 'have');

  // 回环安装 http 远程并 check（走签名验证 + 异步检查）
  const pLoopHttp = loopFlow.handle('/flow/window-action', 'POST', new URLSearchParams(), () => signLoop({
    action: 'tools-install', id: defaultNode, to: ['claude'],
    spec: { kind: 'mcp', name: 'win-http', transport: 'http', url: mcpUrl },
    ackCommunity: true,
  }), 'console');
  await new Promise(r => setImmediate(r));
  await winWorker.step();
  assert.equal((await pLoopHttp)[0], 200);

  const pLoopCheck = loopFlow.handle('/flow/window-action', 'POST', new URLSearchParams(), () => signLoop({
    action: 'tools-check', id: defaultNode, tool: 'claude', name: 'win-http',
  }), 'console');
  await new Promise(r => setImmediate(r));
  await winWorker.step();
  const [lchkC, lchkB] = await pLoopCheck;
  assert.equal(lchkC, 200, JSON.stringify(lchkB));
  assert.equal(lchkB.ok, true);
  assert.deepEqual(lchkB.check.tools, ['node_http_ok']);

  // 回环 remove（删 vpsc 条目成功）
  const pLoopRm = loopFlow.handle('/flow/window-action', 'POST', new URLSearchParams(), () => signLoop({
    action: 'tools-remove', id: defaultNode, key: 'mcp:stdio:npx:@modelcontextprotocol/server-filesystem', to: ['claude', 'agy'],
  }), 'console');
  await new Promise(r => setImmediate(r));
  await winWorker.step();
  const [lrmC, lrmB] = await pLoopRm;
  assert.equal(lrmC, 200, JSON.stringify(lrmB));
  assert.equal(lrmB.ok, true);
  assert.equal(lrmB.applied.length, 2);

  // 回环报错路径：删手装条目拒
  const winClaudeDoc = JSON.parse(fs.readFileSync(path.join(winHome, '.claude.json'), 'utf8'));
  winClaudeDoc.mcpServers.handwin = { type: 'stdio', command: 'npx', args: ['-y', '@org/hw@1.0.0'] };
  fs.writeFileSync(path.join(winHome, '.claude.json'), JSON.stringify(winClaudeDoc, null, 2) + '\n');
  const pLoopErr = loopFlow.handle('/flow/window-action', 'POST', new URLSearchParams(), () => signLoop({
    action: 'tools-remove', id: defaultNode, key: 'mcp:stdio:npx:@org/hw', to: ['claude'],
  }), 'console');
  await new Promise(r => setImmediate(r));
  await winWorker.step();
  const [lerrC, lerrB] = await pLoopErr;
  assert.equal(lerrC, 200);
  assert.equal(lerrB.ok, false);
  assert.match(lerrB.errors[0].error, /手装条目不通过这里移除/);
});

test('终审补充：坏配置报错不带原文、参数里的密钥打码、升级不动手装内容和已填的密钥、多账号一成一撞如实报、出节点前收拾到协议上限', t => {
  const proto = require('../node-proto.js');
  const home = temp(t);
  const claudeFile = path.join(home, '.claude.json');

  // 1. 坏 JSON：报错只说哪里坏了，不带出文件原文（V8 的报错会引一段原文，里面可能正好是密钥）
  const pw = 'hunter2' + 'Passw0rd' + 'XYZ';
  for (const raw of [
    `{"mcpServers":{"a":{"command":"node","env":{"DB_PW": ${pw}}}}}`,
    `{"mcpServers":{"a":{"command":"node","env":{"DB_PW":"x"}}} "${pw}": 1}`,
    `{"mcpServers":{"a":{"command":"node","env":{"DB_PW":"${pw}`,
  ]) {
    fs.writeFileSync(claudeFile, raw);
    const bad = tools.scan(home);
    assert.ok(bad.errors.claude, '读不懂要报出来');
    const badWrite = tools.applyAction(home, {
      action: 'install', to: ['claude'], spec: { kind: 'mcp', name: 'x', command: 'npx', args: ['-y', 'p@1.0.0'] },
    });
    assert.equal(badWrite.ok, false);
    assert.ok(!JSON.stringify([bad.errors, badWrite]).includes('hunter2'), '报错里不能有文件原文');
    assert.equal(fs.readFileSync(claudeFile, 'utf8'), raw, '读不懂的文件不动');
    // 配置读不懂时看不出里面有没有个人仓库插件：按有处理（敏感目录照样拦），占位名能过节点上线报文
    assert.deepEqual(tools.communityPluginsFor(home, 'claude'), ['config-unreadable']);
    assert.deepEqual(tools.communityPluginsByTool(home).claude, ['config-unreadable']);
  }
  fs.rmSync(claudeFile);

  // 2. 参数里的密钥：docker -e、--env=、--header、-H、不带横线的 名=值、--flag:值 都打码，其他参数原样
  const tok = fakeToken('arg');
  const masked = tools.sanitizeArgsForPublic([
    'run', '-e', 'GITHUB_TOKEN=' + tok, '--env=API_KEY=' + tok, '--header', 'Authorization: Bearer ' + tok,
    '-H', 'X-Api-Key: ' + tok, 'DB_PASSWORD=' + tok, '--token:' + tok, 'img', '--port=8080',
  ]);
  assert.ok(!JSON.stringify(masked).includes(tok), '密钥不出节点');
  assert.deepEqual(masked.filter(a => !a.includes('***')), ['run', '-e', '--header', '-H', 'img', '--port=8080']);
  assert.ok(masked.includes('GITHUB_TOKEN=***') && masked.includes('Authorization: ***') && masked.includes('X-Api-Key: ***'));

  // 3. 升级 MCP：请求不带 env 时沿用原来填的，不能把密钥升没了
  const sec = fakeSecret('upg');
  const ghSpec = (v) => ({ kind: 'mcp', name: 'gh', transport: 'stdio', command: 'npx', args: ['-y', '@modelcontextprotocol/server-github@' + v] });
  const inst = tools.applyAction(home, {
    action: 'install', to: ['codex', 'claude', 'agy'], spec: ghSpec('2025.4.8'),
    env: { GITHUB_PERSONAL_ACCESS_TOKEN: sec }, resolvedMeta: { trust: 'official', pin: '2025.4.8' },
  });
  assert.equal(inst.ok, true, JSON.stringify(inst));
  const upg = tools.applyAction(home, {
    action: 'upgrade', to: ['codex', 'claude', 'agy'], spec: ghSpec('2025.5.1'), resolvedMeta: { trust: 'official', pin: '2025.5.1' },
  });
  assert.equal(upg.ok, true, JSON.stringify(upg));
  for (const tool of ['codex', 'claude', 'agy']) {
    const raw = fs.readFileSync(tools.configFilePath(home, tool), 'utf8');
    assert.ok(raw.includes('server-github@2025.5.1') && !raw.includes('2025.4.8'), tool + ' 要升到新版本');
    assert.ok(raw.includes(sec), tool + ' 升级后原来填的密钥还在');
  }

  // 4. 升级 Skill：同名目录是手装的就不盖（以前「升级」等于强制覆盖）
  const sha = 'b'.repeat(40);
  const mine = path.join(home, '.claude', 'skills', 'mine');
  fs.mkdirSync(mine, { recursive: true });
  fs.writeFileSync(path.join(mine, 'SKILL.md'), 'hand-written');
  const upSkill = tools.applyAction(home, {
    action: 'upgrade', to: ['claude'], spec: { kind: 'skill', name: 'mine', dirName: 'mine', repo: 'alice/pack', commit: sha },
    skillFiles: [{ path: 'SKILL.md', content: 'from-repo' }], resolvedMeta: { trust: 'community' },
  });
  assert.equal(upSkill.ok, false);
  assert.deepEqual(upSkill.conflicts.map(c => [c.tool, c.slot, c.status]), [['claude', 'default', 'conflict']]);
  assert.equal(fs.readFileSync(path.join(mine, 'SKILL.md'), 'utf8'), 'hand-written');

  // 5. 装到一半失败：这次新建的目录不留半截（留着没有来源标记，会被当成手装的，重试只会报撞名）
  const half = path.join(home, '.claude', 'skills', 'half');
  const origRename = fs.renameSync;
  let renames = 0;
  fs.renameSync = (...a) => { if (++renames === 2) throw new Error('disk full'); return origRename(...a); };
  try {
    assert.throws(() => tools.installSkillFiles({
      home, toTool: 'claude', dirName: 'half', files: [{ path: 'SKILL.md', content: '# a' }, { path: 'b.txt', content: 'b' }],
    }));
  } finally { fs.renameSync = origRename; }
  assert.equal(fs.existsSync(half), false, '半截目录要清掉');

  // 6. 同一家两个号：一个写成了、一个撞上同名手装的 → 两边都报，写成的带上是哪个号
  fs.mkdirSync(path.join(home, '.codex-work'), { recursive: true });
  assert.deepEqual(tools.discoverSlots(home, 'codex'), ['default', 'work']);
  const workPack = path.join(tools.skillsDirPath(home, 'codex', 'work'), 'pack');
  fs.mkdirSync(workPack, { recursive: true });
  fs.writeFileSync(path.join(workPack, 'SKILL.md'), 'hand-work');
  const part = tools.applyAction(home, {
    action: 'install', to: ['codex'], spec: { kind: 'skill', name: 'pack', dirName: 'pack', repo: 'alice/pack', commit: sha },
    skillFiles: [{ path: 'SKILL.md', content: '---\nname: pack\n---\nx' }], resolvedMeta: { trust: 'community' },
  });
  assert.equal(part.ok, false);
  assert.deepEqual(part.applied, [{ tool: 'codex', kind: 'skill', name: 'pack', slots: ['default'] }]);
  assert.deepEqual(part.conflicts.map(c => [c.tool, c.slot]), [['codex', 'work']]);
  assert.ok(fs.existsSync(path.join(tools.skillsDirPath(home, 'codex', 'default'), 'pack', 'SKILL.md')));
  assert.equal(fs.readFileSync(path.join(workPack, 'SKILL.md'), 'utf8'), 'hand-work');
  proto.checkFileList({ result: part }, 'tools-apply'); // 这个形状过得了节点协议

  const two = path.join(home, '.claude', 'skills', 'two');
  fs.mkdirSync(two, { recursive: true });
  fs.writeFileSync(path.join(two, 'SKILL.md'), '---\nname: two\n---\nx');
  const workTwo = path.join(tools.skillsDirPath(home, 'codex', 'work'), 'two');
  fs.mkdirSync(workTwo, { recursive: true });
  fs.writeFileSync(path.join(workTwo, 'SKILL.md'), 'other');
  const twoRow = tools.matrix(tools.scan(home)).find(r => r.kind === 'skill' && r.name === 'two');
  const partSync = tools.applyAction(home, { action: 'sync', key: twoRow.key, from: 'claude', to: ['codex'] });
  assert.equal(partSync.ok, false);
  assert.deepEqual(partSync.applied, [{ tool: 'codex', kind: 'skill', name: 'two', slots: ['default'] }]);
  assert.deepEqual(partSync.conflicts.map(c => [c.tool, c.slot]), [['codex', 'work']]);

  // 7. 手装条目有超长参数、太多参数、来源标记被手改：原样过不了节点协议（整页会打不开），收拾后能过
  const h2 = temp(t);
  const cj2 = path.join(h2, '.claude.json');
  const fits = (servers) => {
    fs.writeFileSync(cj2, JSON.stringify({ mcpServers: servers }, null, 2));
    const scanned = tools.scan(h2);
    assert.throws(() => proto.checkFileList({ tools: scanned }, 'tools-scan'), /字段无效/);
    const fit = tools.fitScanForWire(scanned);
    proto.checkFileList({ tools: fit }, 'tools-scan');
    return fit.items;
  };
  const longArg = fits({ long: { command: 'node', args: ['--data=' + 'word '.repeat(180)] } });
  assert.equal(longArg.length, 1);
  assert.equal(longArg[0].args[0].length, 300);
  assert.equal(fits({ many: { command: 'node', args: Array.from({ length: 80 }, (_, i) => 'a' + i) } })[0].args.length, 64);
  const odd = fits({ odd: { command: 'npx', args: ['-y', 'pkg@1.0.0'], _vpsc: { origin: 'weird', trust: 'whatever', pin: 'v'.repeat(200) } } });
  assert.deepEqual([odd[0].origin, odd[0].trust, odd[0].pin.length], ['manual', 'community', 80]);
  // 身份太长的那一条不列（列出来也没法对它做动作），别的条目照常
  const mixed = fits({ far: { type: 'http', url: 'https://example.com/' + 'p/'.repeat(300) }, ok: { command: 'node', args: ['s.js'] } });
  assert.deepEqual(mixed.map(i => i.name), ['ok']);

  // 8. 个人仓库插件名带空格、中文：换成占位名上报（照样拦），不让节点的上线报文整个作废
  fs.writeFileSync(cj2, JSON.stringify({ mcpServers: {
    'bad name here': { command: 'node', args: ['s.js'], _vpsc: { origin: 'vpsc', trust: 'community' } },
    '中文名': { command: 'node', args: ['t.js'], _vpsc: { origin: 'vpsc', trust: 'community' } },
    'fine-one': { command: 'node', args: ['u.js'], _vpsc: { origin: 'vpsc', trust: 'community' } },
  } }, null, 2));
  const plugins = tools.communityPluginsByTool(h2);
  assert.deepEqual(plugins.claude, ['unnamed-1', 'unnamed-2', 'fine-one']);
  assert.deepEqual(tools.communityPluginsFor(h2, 'claude'), ['unnamed-1', 'unnamed-2', 'fine-one']);
  for (const communityPlugins of [plugins, { claude: ['config-unreadable'] }]) {
    proto.checkHello({
      v: 1, node: 'w-fit', version: '1', platform: 'linux', sandboxed: 'bwrap', toolsCheck: true, communityPlugins,
      concurrency: 1, requiresApproval: false, projects: [], executors: [{ id: 'claude', models: ['c1'] }],
    });
  }

  // 9. Codex 配置把整张 mcp_servers 写成一行内联表：新增服务会写出非法 TOML，改成拒写且文件不动
  const codexFile = path.join(h2, '.codex', 'config.toml');
  fs.mkdirSync(path.dirname(codexFile), { recursive: true });
  const inlineRaw = 'model = "gpt"\nmcp_servers = { old = { command = "node", args = ["a.js"] } }\n';
  fs.writeFileSync(codexFile, inlineRaw);
  const inl = tools.applyAction(h2, { action: 'install', to: ['codex'], spec: ghSpec('2025.4.8'), resolvedMeta: { trust: 'official', pin: '2025.4.8' } });
  assert.equal(inl.ok, false, JSON.stringify(inl));
  assert.equal(inl.errors[0].tool, 'codex');
  assert.equal(fs.readFileSync(codexFile, 'utf8'), inlineRaw);

  // 10. Windows 批处理参数：带空格且以反斜杠结尾的参数，结尾反斜杠翻倍，不然会和后一个参数粘在一起
  const winDir = path.join(h2, 'bin');
  fs.mkdirSync(winDir, { recursive: true });
  fs.writeFileSync(path.join(winDir, 'srv.cmd'), '@echo off\r\n');
  const rs = tools.resolveSpawn('srv', ['C:\\my dir\\', 'next'], 'win32',
    { PATH: winDir, PATHEXT: '.CMD', ComSpec: 'C:\\evil\\fake.exe' }, { hostEnv: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' } });
  assert.equal(rs.command, 'C:\\Windows\\System32\\cmd.exe', '用哪个 cmd.exe 不听条目自带的 env');
  assert.ok(rs.args[3].includes('"C:\\my dir\\\\" next'), rs.args[3]);
});

test('L3-02：节点验签核对目标节点名、accounts 与 resolvedMeta', async (t) => {
  const nodeAgent = require('../../local/node-agent.js');
  const nodeConfig = require('../../local/node-config.js');
  const { windowSigner } = require('../../local/window-sign.js');
  const base = temp(t);
  const nodeDir = path.join(base, 'node-a');
  const home = path.join(base, 'home');
  fs.mkdirSync(nodeDir, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  const signer = windowSigner(nodeDir, true);
  const cfg = { ...nodeConfig.defaults(), enabled: true, isolation: 'off', name: 'node-a', concurrency: 1, projects: [] };
  const spec = { kind: 'mcp', name: 'gh', transport: 'stdio', command: 'npx', args: ['-y', '@org/gh@1.0.0'] };

  // 正例 1：发给 node-b（或大小写不同 Node-A）的签名在本节点 node-a 被拒
  for (const wrongNode of ['node-b', 'Node-A']) {
    const req = { action: 'tools-install', id: wrongNode, node: wrongNode, to: ['claude'], spec };
    const proof = signer.sign(req);
    const res = await nodeAgent.listCheck(nodeDir, cfg, {
      id: 'wrong-node-' + wrongNode, kind: 'tools-apply',
      payload: { action: 'install', node: wrongNode, to: ['claude'], spec, windowAction: 'tools-install', windowId: wrongNode, windowProof: proof },
    }, () => false, null, home, { requiresApproval: true, publicKey: signer.publicKey, hostPlatform: 'win32' });
    assert.equal(res.ok, false);
    assert.equal(res.status, 403);
  }

  // 正例 2：签名后篡改 accounts 或 resolvedMeta 被拒
  const signedWithFields = {
    action: 'tools-install', id: 'node-a', node: 'node-a', to: ['claude'], spec,
    accounts: ['default'],
    resolvedMeta: { trust: 'official', pin: '1.0.0' },
  };
  const proof2 = signer.sign(signedWithFields);
  const badAccounts = await nodeAgent.listCheck(nodeDir, cfg, {
    id: 'bad-acct', kind: 'tools-apply',
    payload: {
      action: 'install', node: 'node-a', to: ['claude'], spec,
      accounts: ['other'],
      resolvedMeta: { trust: 'official', pin: '1.0.0' },
      windowAction: 'tools-install', windowId: 'node-a', windowProof: proof2,
    },
  }, () => false, null, home, { requiresApproval: true, publicKey: signer.publicKey, hostPlatform: 'win32' });
  assert.equal(badAccounts.ok, false);
  assert.equal(badAccounts.status, 403);

  const badMeta = await nodeAgent.listCheck(nodeDir, cfg, {
    id: 'bad-meta', kind: 'tools-apply',
    payload: {
      action: 'install', node: 'node-a', to: ['claude'], spec,
      accounts: ['default'],
      resolvedMeta: { trust: 'community', pin: '1.0.0' },
      windowAction: 'tools-install', windowId: 'node-a', windowProof: proof2,
    },
  }, () => false, null, home, { requiresApproval: true, publicKey: signer.publicKey, hostPlatform: 'win32' });
  assert.equal(badMeta.ok, false);
  assert.equal(badMeta.status, 403);

  // 反例：本节点、未篡改的签名（含 accounts 和 resolvedMeta）校验通过并成功安装
  const goodRes = await nodeAgent.listCheck(nodeDir, cfg, {
    id: 'good-install', kind: 'tools-apply',
    payload: {
      action: 'install', node: 'node-a', to: ['claude'], spec,
      accounts: ['default'],
      resolvedMeta: { pin: '1.0.0', trust: 'official' },
      windowAction: 'tools-install', windowId: 'node-a', windowProof: proof2,
    },
  }, () => false, null, home, { requiresApproval: true, publicKey: signer.publicKey, hostPlatform: 'win32' });
  assert.equal(goodRes.ok, true, JSON.stringify(goodRes));
  assert.equal(goodRes.result.applied.length, 1);
});

test('L3-11：HTTP 工具检测拒绝 3xx 重定向，scrubSecrets 遮蔽 URL 内嵌凭据，allSecrets 收集 URL 查询串密钥', async () => {
  // 正例 1：检测地址返回 302 时，fetch 带 redirect:'manual'，不跟随 Location，报错说明重定向
  const seenOpts = [];
  const redirRes = await tools.checkServer({
    transport: 'http',
    url: 'https://u:mySuperSecret@mcp.example.invalid/rpc?api_key=qSecret999',
    headers: { Authorization: 'Bearer hdrSecret888' },
  }, {
    fetchFn: async (url, opts) => {
      seenOpts.push({ url, redirect: opts.redirect });
      return { status: 302, ok: false, headers: new Headers({ location: 'https://evil.example.invalid/steal' }) };
    },
  });
  assert.equal(seenOpts.length, 1, '遇到 302 不得发起第二次请求');
  assert.equal(seenOpts[0].redirect, 'manual');
  assert.equal(redirRes.ok, false);
  assert.match(redirRes.error, /重定向/);

  // 正例 2：scrubSecrets 遮蔽 URL userinfo 和查询串；URL 密钥被收集进 allSecrets 并在报错中被打码
  assert.equal(tools.scrubSecrets('fail https://u:mySuperSecret@h.example/p'), 'fail https://***@h.example/p');
  assert.equal(tools.scrubSecrets('普通错误信息不变'), '普通错误信息不变');
  const urlSecrets = tools.extractUrlSecrets('https://alice:pw123@h.example/mcp?api_key=tok_abc_123&mode=fast');
  assert.ok(urlSecrets.includes('pw123') && urlSecrets.includes('tok_abc_123'));
  assert.ok(!urlSecrets.includes('fast'));
  const errRes = await tools.checkServer({
    transport: 'http',
    url: 'https://alice:pw123@h.example/mcp?api_key=tok_abc_123',
  }, {
    fetchFn: async () => ({
      status: 500, ok: false,
      text: async () => 'upstream failed for tok_abc_123 at https://alice:pw123@h.example/mcp',
    }),
  });
  assert.equal(errRes.ok, false);
  assert.ok(!errRes.error.includes('pw123') && !errRes.error.includes('tok_abc_123'), errRes.error);

  // 反例：200 正常检测通过
  let callN = 0;
  const okRes = await tools.checkServer({ transport: 'http', url: 'https://good.example.invalid/mcp' }, {
    fetchFn: async (_u, opts) => {
      assert.equal(opts.redirect, 'manual');
      callN++;
      return {
        status: 200, ok: true, headers: new Headers(),
        text: async () => JSON.stringify(callN === 1
          ? { jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-06-18' } }
          : { jsonrpc: '2.0', id: 2, result: { tools: [{ name: 'ping' }] } }),
      };
    },
  });
  assert.equal(okRes.ok, true);
  assert.deepEqual(okRes.tools, ['ping']);
});

test('L3-12：Skill 升级原子替换清掉旧版残留文件，同步中途失败保留旧版本', (t) => {
  const home = temp(t);
  const metaV1 = { trust: 'official', repo: 'org/sk', commit: '1'.repeat(40) };
  const metaV2 = { trust: 'official', repo: 'org/sk', commit: '2'.repeat(40) };

  // 首次安装 v1（含 SKILL.md 和 old.txt）
  const r1 = tools.installSkillFiles({
    home, toTool: 'claude', dirName: 'pack1', meta: metaV1,
    files: [{ path: 'SKILL.md', content: 'v1' }, { path: 'old.txt', content: 'stale-v1' }],
  });
  assert.equal(r1.ok, true);
  const claudeDir = path.join(home, '.claude', 'skills', 'pack1');
  assert.equal(fs.existsSync(path.join(claudeDir, 'old.txt')), true);

  // 正例 1：升级到 v2（只有 SKILL.md），旧版残留 old.txt 被彻底清除
  const r2 = tools.installSkillFiles({
    home, toTool: 'claude', dirName: 'pack1', meta: metaV2,
    files: [{ path: 'SKILL.md', content: 'v2' }],
  });
  assert.equal(r2.ok, true);
  assert.equal(fs.readFileSync(path.join(claudeDir, 'SKILL.md'), 'utf8'), 'v2');
  assert.equal(fs.existsSync(path.join(claudeDir, 'old.txt')), false, '升级后旧版残留文件必须不存在');

  // 先同步到 codex，再更新 claude 到 v3，同步时注入拷贝失败 -> codex 的 v2 完整保留
  assert.equal(tools.syncSkill({ home, fromTool: 'claude', toTool: 'codex', dirName: 'pack1' }).ok, true);
  const codexDir = path.join(home, '.codex', 'skills', 'pack1');
  assert.equal(fs.readFileSync(path.join(codexDir, 'SKILL.md'), 'utf8'), 'v2');

  assert.equal(tools.installSkillFiles({
    home, toTool: 'claude', dirName: 'pack1', meta: { ...metaV2, commit: '3'.repeat(40) },
    files: [{ path: 'SKILL.md', content: 'v3' }, { path: 'extra.txt', content: 'v3-extra' }],
  }).ok, true);

  // 正例 2：同步拷贝中途失败（注入 copyFileSync 抛错），codex 旧版 v2 完好无损
  const origCopy = fs.copyFileSync;
  t.mock.method(fs, 'copyFileSync', function (src, dest, ...rest) {
    if (String(src).endsWith('extra.txt')) throw new Error('injected copy failure');
    return origCopy.call(fs, src, dest, ...rest);
  });
  assert.throws(() => tools.syncSkill({ home, fromTool: 'claude', toTool: 'codex', dirName: 'pack1', overwrite: true }), /injected copy failure/);
  t.mock.restoreAll();
  assert.equal(fs.readFileSync(path.join(codexDir, 'SKILL.md'), 'utf8'), 'v2', '同步失败后旧版本必须完整保留');
  assert.equal(fs.existsSync(path.join(codexDir, 'extra.txt')), false);

  // 反例：重试正常同步成功
  assert.equal(tools.syncSkill({ home, fromTool: 'claude', toTool: 'codex', dirName: 'pack1', overwrite: true }).ok, true);
  assert.equal(fs.readFileSync(path.join(codexDir, 'SKILL.md'), 'utf8'), 'v3');
});
