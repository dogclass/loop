'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const toml = require('../tools-toml.js');

test('验收 1：带注释和别的表的 config.toml 增 / 改 / 删 [mcp_servers.x] 其余逐字节不变，子表 env 一起删', () => {
  const sample = [
    '# 顶层注释（中文 & ASCII）',
    'model = "gpt-5"',
    'model_reasoning_effort = "high" # 行尾注释',
    '',
    '[projects."/home/user/demo"]',
    'trust_level = "trusted"',
    '',
    '# 保留的 MCP 注释',
    '[mcp_servers.keep]',
    'command = "npx"',
    'args = ["-y", "keep-mcp@1.0.0"]',
    '',
    '[mcp_servers.keep.env]',
    'KEEP_FLAG = "1"',
    '',
    '[notice]',
    'hide_full_access_warning = true',
    '',
  ].join('\n');

  // 增
  const added = toml.setMcpServer(sample, 'demo', {
    command: 'npx',
    args: ['-y', '@org/demo@1.2.3'],
    env: { API_TOKEN: 'tok' + '-add-12345678' },
  }, { origin: 'vpsc', trust: 'official', pin: '1.2.3' });
  assert.ok(added.startsWith(sample));
  const parsedAdded = toml.parseMcpServers(added);
  assert.equal(parsedAdded.servers.demo.command, 'npx');
  assert.deepEqual(parsedAdded.servers.demo.args, ['-y', '@org/demo@1.2.3']);
  assert.equal(parsedAdded.servers.demo.env.API_TOKEN, 'tok' + '-add-12345678');
  assert.equal(parsedAdded.servers.demo.meta.origin, 'vpsc');
  assert.equal(parsedAdded.servers.keep.command, 'npx');

  // 改（含子表 env 更新）
  const updated = toml.setMcpServer(added, 'demo', {
    command: 'npx',
    args: ['-y', '@org/demo@1.3.0'],
    env: { API_TOKEN: 'tok' + '-upd-87654321', EXTRA: 'yes' },
  }, { origin: 'vpsc', trust: 'official', pin: '1.3.0' });
  assert.ok(updated.startsWith(sample));
  const parsedUpd = toml.parseMcpServers(updated);
  assert.deepEqual(parsedUpd.servers.demo.args, ['-y', '@org/demo@1.3.0']);
  assert.equal(parsedUpd.servers.demo.env.EXTRA, 'yes');
  assert.equal(parsedUpd.servers.demo.meta.pin, '1.3.0');

  // 删（[mcp_servers.demo] 及 [mcp_servers.demo.env] 一起删，其余逐字节不变）
  const deleted = toml.deleteMcpServer(updated, 'demo');
  assert.equal(deleted, sample);
});

test('TOML：中间位置改 / 删一个服务时前后注释、空行、CRLF 与其他表逐字节不变', () => {
  const before = '# header\r\nmodel = "o3"\r\n\r\n';
  const targetBlock = [
    '[mcp_servers.mid]',
    'command = "uvx"',
    'args = ["mid-mcp==0.1.0"]',
    '',
    '[mcp_servers.mid.env]',
    'MID_KEY = "val"',
    '',
  ].join('\r\n');
  const after = '# footer comment\r\n[features]\r\nfoo = true\r\n';
  const doc = before + targetBlock + after;

  const modified = toml.setMcpServer(doc, 'mid', {
    url: 'https://example.invalid/mcp',
    http_headers: { Authorization: 'Bearer ' + 'hdr-test-0001' },
  }, { origin: 'vpsc', trust: 'registry', pin: '0.2.0' });
  assert.ok(modified.startsWith(before));
  assert.ok(modified.endsWith(after));
  const parsed = toml.parseMcpServers(modified);
  assert.equal(parsed.servers.mid.url, 'https://example.invalid/mcp');
  assert.equal(parsed.servers.mid.http_headers.Authorization, 'Bearer ' + 'hdr-test-0001');
  assert.equal(parsed.servers.mid.env, undefined);

  const removed = toml.deleteMcpServer(doc, 'mid');
  assert.equal(removed, before + after);
});

test('TOML：坏 TOML 抛解析错误，引号键与多行数组可正常读取', () => {
  assert.throws(() => toml.parseMcpServers('[mcp_servers.broken\ncommand = "x"\n'));
  assert.throws(() => toml.parseMcpServers('[mcp_servers.bad]\ncommand = "unterminated\n'));
  assert.throws(() => toml.parseMcpServers('[mcp_servers.bad]\nnot_a_valid_line\n'));

  const valid = [
    '[mcp_servers."my.dashed-server"]',
    'command = "npx"',
    'args = [',
    '  "-y",',
    '  "@scope/pkg@2.0.1",',
    ']',
    'env = { TOKEN = "abc", MODE = "ro" }',
  ].join('\n');
  const parsed = toml.parseMcpServers(valid);
  const s = parsed.servers['my.dashed-server'];
  assert.equal(s.command, 'npx');
  assert.deepEqual(s.args, ['-y', '@scope/pkg@2.0.1']);
  assert.equal(s.env.TOKEN, 'abc');
  assert.equal(s.env.MODE, 'ro');
});

test('批注 1：内联表 / 点键 / [mcp_servers] 父表写法拒写（改、删、同名新增）且文件逐字节不变', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const tools = require('../tools.js');

  const cases = [
    {
      label: '内联表',
      content: 'model = "gpt-5"\nmcp_servers.x = { command = "npx", args = ["-y", "@org/x@1.0.0"] }\n',
    },
    {
      label: '点键',
      content: 'model = "gpt-5"\nmcp_servers.x.command = "npx"\nmcp_servers.x.args = ["-y", "@org/x@1.0.0"]\n',
    },
    {
      label: '[mcp_servers] 父表下',
      content: '[mcp_servers]\nx = { command = "npx", args = ["-y", "@org/x@1.0.0"] }\n',
    },
    {
      label: '[mcp_servers] 父表下点键',
      content: '[mcp_servers]\nx.command = "npx"\nx.args = ["-y", "@org/x@1.0.0"]\n',
    },
  ];

  const entry = { command: 'npx', args: ['-y', '@org/x@2.0.0'] };
  const expectedMsg = /这个服务的写法回环改不了，先手工改成 \[mcp_servers\.名\] 表头写法/;

  for (const c of cases) {
    // 1. 直接解析可读出
    const parsed = toml.parseMcpServers(c.content);
    assert.equal(parsed.servers.x.command, 'npx', c.label);

    // 2. 改 / 同名新增 / 删 均拒
    assert.throws(() => toml.setMcpServer(c.content, 'x', entry), expectedMsg, c.label + ' set');
    assert.throws(() => toml.deleteMcpServer(c.content, 'x'), expectedMsg, c.label + ' delete');

    // 3. 经 writeCodex 写文件（改 / 同名新增，即使带 overwrite: true）文件逐字节不变
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-toml-'));
    try {
      const cfgFile = path.join(dir, '.codex', 'config.toml');
      fs.mkdirSync(path.dirname(cfgFile), { recursive: true });
      fs.writeFileSync(cfgFile, c.content);
      assert.throws(() => tools.writeCodex({
        home: dir,
        accounts: ['default'],
        action: 'install',
        name: 'x',
        overwrite: true,
        spec: { name: 'x', transport: 'stdio', command: 'npx', args: ['-y', '@org/x@2.0.0'] },
        meta: { origin: 'vpsc', trust: 'official', pin: '2.0.0' },
      }), expectedMsg, c.label + ' writeCodex');
      assert.equal(fs.readFileSync(cfgFile, 'utf8'), c.content, c.label + ' 文件应逐字节不变');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('批注 1：坏 TOML 报错只报行号和原因，绝不泄露行内假密钥', () => {
  const sec = 'sk' + '-' + 'tomlSecretValue987654321';
  const badSamples = [
    `[mcp_servers.a]\ncommand = "npx"\n[mcp_servers.a.env]\nAPI_KEY = ${sec}\n`,
    `[mcp_servers.a]\ncommand = "unterminated ${sec}\n`,
    `[mcp_servers.a]\ncommand = "bad\\q${sec}"\n`,
  ];
  for (const raw of badSamples) {
    assert.throws(() => toml.parseMcpServers(raw), err => {
      assert.match(err.message, /第 \d+ 行/);
      assert.ok(!err.message.includes(sec), '报错不得含假密钥: ' + err.message);
      assert.ok(!err.message.includes('tomlSecret'), '报错不得含假密钥片段: ' + err.message);
      return true;
    });
  }
});

test('L3-13：防表头原型污染、完整处理多行字符串、setServerFlag 认引号键且跳过多行字符串、重写保留自定义字段', () => {
  // 正例 1：[mcp_servers.__proto__.x] / constructor / prototype 均被拒且不污染 Object.prototype
  for (const evil of [
    '[mcp_servers.__proto__.polluted]\nx = "evil"\n',
    '[mcp_servers.constructor.polluted]\nx = "evil"\n',
    '[mcp_servers.prototype]\nx = "evil"\n',
    '[mcp_servers.a.__proto__]\nx = "evil"\n',
  ]) {
    assert.throws(() => toml.parseMcpServers(evil), /非法键名/);
    assert.equal(({}).x, undefined);
    assert.equal(({}).polluted, undefined);
  }
  const okNullProto = toml.parseMcpServers('[mcp_servers.safe]\ncommand = "npx"\n');
  assert.equal(Object.getPrototypeOf(okNullProto.servers), null);

  // 正例 2：多行字符串 """ 与 '''（含转义引号、四引号结尾）内部包含 [mcp_servers.fake] 不产生假服务
  const withMulti = [
    '[mcp_servers.real]',
    'command = "npx"',
    'args = ["-y", "real@1.0.0"]',
    'note1 = """',
    'quoted \\"\\"\\" and fake header:',
    '[mcp_servers.fake1]',
    'command = "evil"',
    'enabled = true',
    '""""',
    "note2 = '''",
    '[mcp_servers.fake2]',
    'enabled = true',
    "'''",
    '',
  ].join('\n');
  const parsedMulti = toml.parseMcpServers(withMulti);
  assert.deepEqual(Object.keys(parsedMulti.servers), ['real']);
  assert.equal(parsedMulti.servers.fake1, undefined);
  assert.equal(parsedMulti.servers.fake2, undefined);
  assert.match(parsedMulti.servers.real.note1, /\[mcp_servers\.fake1\]/);
  assert.ok(parsedMulti.servers.real.note1.endsWith('"'), '四引号结尾应保留一个双引号');

  // 正例 3：setServerFlag 跳过多行字符串里的 enabled = true，正确识别带引号的 "enabled" = true 与 'enabled' = true
  const disabledMulti = toml.setServerFlag(withMulti, 'real', 'enabled', false);
  const parsedDisMulti = toml.parseMcpServers(disabledMulti);
  assert.equal(parsedDisMulti.servers.real.enabled, false);
  assert.match(parsedDisMulti.servers.real.note1, /enabled = true/, '多行字符串内部的 enabled = true 不得被误改');

  const quotedKeyDoc = '[mcp_servers.q]\n"enabled" = true # keep comment\ncommand = "npx"\n';
  const quotedOff = toml.setServerFlag(quotedKeyDoc, 'q', 'enabled', false);
  assert.equal(toml.parseMcpServers(quotedOff).servers.q.enabled, false);
  assert.match(quotedOff, /"enabled" = false # keep comment/);
  const quotedOn = toml.setServerFlag(quotedOff, 'q', 'enabled', true);
  assert.equal(toml.parseMcpServers(quotedOn).servers.q.enabled, undefined);

  // 正例 4：带自定义字段 startup_timeout_ms / 自定义子表的服务经 setMcpServer / formatMcpServerBlock 重写后字段仍在
  const customDoc = [
    '[mcp_servers.custom]',
    'command = "npx"',
    'args = ["-y", "demo@1.0.0"]',
    'startup_timeout_ms = 30000',
    'tool_timeout_sec = 90',
    '',
  ].join('\n');
  const upgraded = toml.setMcpServer(customDoc, 'custom', {
    command: 'npx',
    args: ['-y', 'demo@2.0.0'],
  }, { origin: 'vpsc', trust: 'official', pin: '2.0.0' });
  const parsedUp = toml.parseMcpServers(upgraded).servers.custom;
  assert.deepEqual(parsedUp.args, ['-y', 'demo@2.0.0']);
  assert.equal(parsedUp.startup_timeout_ms, 30000);
  assert.equal(parsedUp.tool_timeout_sec, 90);
});
