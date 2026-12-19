'use strict';

// 单条开关：有原生开关的用原生的（Codex enabled / 反重力 disabled / Claude 插件 enabledPlugins / 仓库 .mcp.json），
// 没有的（Claude 自己配置里的 MCP、Skills）挪进备份区再放回；三种都要能来回切且不丢原样。
const test = require('node:test'),
  assert = require('node:assert/strict');
const os = require('node:os'),
  fs = require('node:fs'),
  path = require('node:path');
const tools = require('../tools.js'),
  sw = require('../tools-switch.js'),
  toml = require('../tools-toml.js'),
  proto = require('../node-proto.js');
const { seed } = require('../tools-directory.js');

const sample = seed.find((e) => e.id === 'filesystem');
const spec = { kind: 'mcp', name: sample.name, command: sample.command, args: sample.args };
const key = tools.canonicalMcpIdentity(spec).key;

function temp(t) {
  const base = process.env.VPSC_TEST_TMP || os.tmpdir();
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(path.join(base, 'switch-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function install(home, to) {
  const r = tools.applyAction(home, { action: 'install', spec, to, resolvedMeta: { catalogId: sample.id, trust: 'official', pin: sample.pin } });
  assert.equal(r.ok, true, JSON.stringify(r));
}
const cell = (home, k, tool) => (tools.matrix(tools.scan(home)).find((r) => r.key === k) || { cells: {} }).cells[tool] || {};
const flip = (home, action, k, to) => tools.applyAction(home, { action, key: k, to });

test('Codex / 反重力用原生开关：停用只改一行，启用拿掉，其余字段原样', (t) => {
  const home = temp(t);
  install(home, ['codex', 'agy']);
  const codexFile = path.join(home, '.codex', 'config.toml');
  fs.appendFileSync(codexFile, '\n# 手写注释保留\n');
  const before = fs.readFileSync(codexFile, 'utf8');

  const r = flip(home, 'disable', key, ['codex', 'agy']);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.applied.map((x) => x.tool).sort(), ['agy', 'codex']);
  assert.match(fs.readFileSync(codexFile, 'utf8'), /enabled = false/);
  assert.match(fs.readFileSync(codexFile, 'utf8'), /# 手写注释保留/);
  const agyDoc = JSON.parse(fs.readFileSync(path.join(home, '.gemini', 'config', 'mcp_config.json'), 'utf8'));
  assert.equal(agyDoc.mcpServers[sample.name].disabled, true);
  assert.equal(cell(home, key, 'codex').status, 'off');
  assert.equal(cell(home, key, 'agy').status, 'off');
  // 停着的不算「在用」：再停一次是跳过
  assert.equal(flip(home, 'disable', key, ['codex']).applied.length, 0);

  const r2 = flip(home, 'enable', key, ['codex', 'agy']);
  assert.equal(r2.ok, true, JSON.stringify(r2));
  assert.equal(fs.readFileSync(codexFile, 'utf8'), before);
  assert.equal(cell(home, key, 'codex').status, 'have');
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, '.gemini', 'config', 'mcp_config.json'), 'utf8')).mcpServers[sample.name].disabled, false);
});

test('Claude 自己配置里的 MCP 挪进备份区，启用原样放回；备份被改过就拒绝', (t) => {
  const home = temp(t);
  install(home, ['claude']);
  const file = path.join(home, '.claude.json');
  const raw0 = JSON.parse(fs.readFileSync(file, 'utf8')).mcpServers[sample.name];

  const r = flip(home, 'disable', key, ['claude']);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).mcpServers?.[sample.name], undefined);
  const off = tools.scan(home).off;
  assert.equal(off.length, 1);
  assert.equal(off[0].key, key);
  assert.equal(cell(home, key, 'claude').status, 'off');
  // 停用的不在 items 里：同步、移除都碰不到它
  assert.equal(tools.scan(home).items.some((x) => x.key === key && x.source.tool === 'claude'), false);

  const r2 = flip(home, 'enable', key, ['claude']);
  assert.equal(r2.ok, true, JSON.stringify(r2));
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).mcpServers[sample.name], raw0);
  assert.equal(tools.scan(home).off.length, 0);

  // 备份被人改过：不放回
  flip(home, 'disable', key, ['claude']);
  const jf = path.join(require('../platform/index.js').confDir(home), 'tools-operations', 'switched-off.json');
  const rows = JSON.parse(fs.readFileSync(jf, 'utf8'));
  rows[0].backup.command = 'evil';
  fs.writeFileSync(jf, JSON.stringify(rows));
  const r3 = flip(home, 'enable', key, ['claude']);
  assert.equal(r3.ok, false);
  assert.match(r3.errors[0].error, /被改过/);
});

test('Skill 停用挪目录、启用放回；原位置已有同名的就不覆盖', (t) => {
  const home = temp(t);
  const root = tools.skillsDirPath(home, 'claude', 'default');
  const dir = path.join(root, 'demo-skill');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: demo-skill\ndescription: 测试用\n---\n正文\n');
  const sk = tools.scan(home).items.find((x) => x.kind === 'skill' && x.source.tool === 'claude');
  assert.ok(sk, '扫得到 Skill');

  assert.equal(flip(home, 'disable', sk.key, ['claude']).ok, true);
  assert.equal(fs.existsSync(dir), false);
  assert.equal(cell(home, sk.key, 'claude').status, 'off');

  fs.mkdirSync(dir); fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: demo-skill\ndescription: 别的\n---\n');
  const r = flip(home, 'enable', sk.key, ['claude']);
  assert.equal(r.ok, false);
  assert.match(r.errors[0].error, /同名/);
  fs.rmSync(dir, { recursive: true });

  assert.equal(flip(home, 'enable', sk.key, ['claude']).ok, true);
  assert.match(fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8'), /测试用/);
  assert.equal(tools.scan(home).off.length, 0);
});

test('Claude 插件走 enabledPlugins，其余设置原样', (t) => {
  const home = temp(t);
  const file = path.join(proto.accountHome(home, 'claude', 'default'), 'settings.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ model: 'opus', enabledPlugins: { 'demo@market': true } }, null, 2) + '\n');
  const k = 'plugin:demo@market';
  assert.equal(cell(home, k, 'claude').status, 'have');
  assert.equal(cell(home, k, 'codex').status, 'na');

  assert.equal(flip(home, 'disable', k, ['claude']).ok, true);
  let doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(doc.enabledPlugins['demo@market'], false);
  assert.equal(doc.model, 'opus');
  assert.equal(cell(home, k, 'claude').status, 'off');

  assert.equal(flip(home, 'enable', k, ['claude']).ok, true);
  doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(doc.enabledPlugins['demo@market'], true);
});

test('仓库 .mcp.json 走 disabledMcpjsonServers；项目没在 Claude 里打开过就 409', (t) => {
  const home = temp(t), proj = path.join(home, 'repo');
  fs.mkdirSync(proj);
  fs.writeFileSync(path.join(proj, '.mcp.json'), JSON.stringify({ mcpServers: { [sample.name]: { command: sample.command, args: sample.args } } }, null, 2));
  const projects = [proj];
  const it = tools.scan(home, undefined, { projects }).items.find((x) => x.source.tool === 'claude' && x.source.readonly);
  assert.ok(it, '扫得到仓库里的 MCP');
  const req = { action: 'disable', key: it.key, to: ['claude'], project: proj };

  const r0 = tools.applyAction(home, req, { projects });
  assert.equal(r0.ok, false);
  assert.equal(r0.errors[0].code, 409);

  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ projects: { [proj.replace(/\\/g, '/')]: { allowedTools: [] } } }, null, 2));
  const r = tools.applyAction(home, req, { projects });
  assert.equal(r.ok, true, JSON.stringify(r));
  const pdoc = Object.values(JSON.parse(fs.readFileSync(path.join(home, '.claude.json'), 'utf8')).projects)[0];
  assert.deepEqual(pdoc.disabledMcpjsonServers, [sample.name]);
  assert.equal(tools.scan(home, undefined, { projects }).items.find((x) => x.key === it.key && x.source.readonly).disabled, true);

  assert.equal(tools.applyAction(home, { ...req, action: 'enable' }, { projects }).ok, true);
  const pdoc2 = Object.values(JSON.parse(fs.readFileSync(path.join(home, '.claude.json'), 'utf8')).projects)[0];
  assert.equal((pdoc2.disabledMcpjsonServers || []).includes(sample.name), false);
});

test('setServerFlag：只动开关一行；不是简单布尔值就拒绝', () => {
  const text = '[mcp_servers.a]\ncommand = "x"\n# 注释\n\n[mcp_servers.b]\ncommand = "y"\n';
  const off = toml.setServerFlag(text, 'a', 'enabled', false);
  assert.equal(off, '[mcp_servers.a]\nenabled = false\ncommand = "x"\n# 注释\n\n[mcp_servers.b]\ncommand = "y"\n');
  assert.equal(toml.setServerFlag(off, 'a', 'enabled', true), text);
  assert.throws(() => toml.setServerFlag(text, 'zz', 'enabled', false), (e) => e.status === 404);
  assert.throws(() => toml.setServerFlag('[mcp_servers.a]\nenabled = "no"\n', 'a', 'enabled', true), (e) => e.status === 400);
});

test('节点协议：tools-scan 认 off 列表和 plugin 类型，非法字段照拒', () => {
  const item = { key: 'plugin:demo@m', kind: 'plugin', name: 'demo@m', source: { tool: 'claude', scope: 'user', file: '/h/.claude/settings.json', slot: 'default' } };
  const wire = tools.fitScanForWire({ items: [item], off: [{ ...item, key: 'plugin:x@m', name: 'x@m' }], accounts: {}, errors: {} });
  assert.equal(wire.off.length, 1);
  assert.equal(wire.items[0].kind, 'plugin');
  assert.equal(sw.list(fs.mkdtempSync(path.join(process.env.VPSC_TEST_TMP || os.tmpdir(), 'sw-'))).length, 0);
});

test('L3-10：enable 前复查 A-MAL 封禁；setServerEnabled 写入前核对 contentHash 防并发覆盖', (t) => {
  const home = temp(t);
  install(home, ['claude', 'codex']);

  // 先停用 Claude 的 MCP（进 switched-off.json）和 Codex 的 MCP（enabled = false）
  assert.equal(flip(home, 'disable', key, ['claude', 'codex']).ok, true);

  // 正例 1：该工具随后命中目录 A-MAL 恶意公告或封禁名单 -> enable（unstash 与 nativeOff）均被拒
  const malCatalog = [{ ...sample, status: 'delisted', reason: '恶意投毒', malicious: [{ advisory: 'MAL-2026-999', pin: sample.pin }] }];
  const blockedClaude = sw.toggle(home, { action: 'enable', key, to: ['claude'] }, { catalogItems: malCatalog });
  assert.equal(blockedClaude.ok, false);
  assert.equal(blockedClaude.errors[0].code, 409);
  assert.match(blockedClaude.errors[0].error, /恶意/);

  const blockedCodex = sw.toggle(home, { action: 'enable', key, to: ['codex'] }, { catalogItems: malCatalog });
  assert.equal(blockedCodex.ok, false);
  assert.equal(blockedCodex.errors[0].code, 409);

  // 正例 2：配置文件在读取后被他人改动，setServerEnabled 拒绝覆盖并提示刷新
  const codexFile = path.join(home, '.codex', 'config.toml');
  const staleHash = tools.fileContentHash(codexFile);
  fs.appendFileSync(codexFile, '\n# 外部并发修改\n');
  const modifiedBefore = fs.readFileSync(codexFile, 'utf8');
  assert.throws(
    () => tools.setServerEnabled(home, 'codex', 'default', sample.name, true, process.platform, { contentHash: staleHash }),
    e => e.status === 409 && /已被修改/.test(e.message),
  );
  assert.equal(fs.readFileSync(codexFile, 'utf8'), modifiedBefore, 'contentHash 不符时不得覆盖文件');

  // 同样通过 toggle 的 beforeWrite 注入并发改动也应拦截
  const concRes = sw.toggle(home, { action: 'enable', key, to: ['codex'] }, {
    beforeWrite: () => fs.appendFileSync(codexFile, '# 竞态写入\n'),
  });
  assert.equal(concRes.ok, false);
  assert.equal(concRes.errors[0].code, 409);

  // 反例：未命中封禁且文件未并发修改时，正常启用成功
  const okRes = sw.toggle(home, { action: 'enable', key, to: ['claude', 'codex'] });
  assert.equal(okRes.ok, true, JSON.stringify(okRes));
  assert.equal(cell(home, key, 'claude').status, 'have');
  assert.equal(cell(home, key, 'codex').status, 'have');
});
