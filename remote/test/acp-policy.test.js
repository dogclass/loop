'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const { decide, flowTool } = require('../acp-policy.js');
const { TOOLS } = require('../flow-mcp.js');
function paths(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-policy-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'project'); fs.mkdirSync(root);
  const denied = ['conf', 'vpsc-conf', '.ssh', '.agy-homes', '.claude-slot', '.codex-slot', 'opencode'].map(d => path.join(root, d));
  return { dir, root, policy: { roots: [root], denied } };
}
test('读与搜索逐路径判定，包括不存在的后代、项目边界、凭据目录和目录联接', t => {
  const { dir, root, policy } = paths(t);
  for (const kind of ['read','search']) {
    const check = (...files) => decide({ kind, locations: files.map(path => ({ path })) }, policy);
    assert.equal(check().allow, false);
    assert.equal(check(path.join(root, 'src/missing')).allow, true);
    assert.equal(check(root, root + '-old').allow, false);
    const git = check(path.join(root, '.git/config'));
    assert.equal(git.rule, 2); assert.equal(git.allow, false);
    for (const d of policy.denied) assert.equal(check(path.join(d, 'private')).allow, false);
    assert.equal(check(path.join(root, 'ok'), path.join(root, '.git/HEAD')).allow, false);
    assert.equal(check(path.join(root, 'ok'), 'relative').allow, false);
  }
  fs.symlinkSync(dir, path.join(root, 'outside'), 'junction');
  assert.equal(decide({ kind: 'read', locations: [{ path: path.join(root, 'outside/missing') }] }, policy).allow, false);
  fs.mkdirSync(policy.denied[0]);
  fs.symlinkSync(policy.denied[0], path.join(root, 'alias'), 'junction');
  assert.equal(decide({ kind: 'search', locations: [{ path: path.join(root, 'alias/missing') }] }, policy).rule, 2);
});
test('仅已登记 flow 工具的完整标题可以执行', () => {
  const testCall = (kind, title) => decide({ kind, title }, { roots: [], denied: [] }).allow;
  for (const t of TOOLS) assert.equal(testCall('other', 'Run mcp_flow_' + t.name), true);
  for (const t of ['Run mcp_other_x','Run mcp_flow_不存在的','Run mcp_flow_jobs\n','Run mcp_flow_jobs extra']) assert.equal(testCall('other', t), false);
  for (const k of ['edit','execute','delete','move','fetch','think','switch_mode','unknown']) assert.equal(testCall(k, 'Run mcp_flow_jobs'), false);
});
test('反重力 1.5.x 的 MCP 写法（kind=execute + rawInput）：只放自家 flow 服务里登记过、标题对得上的工具', () => {
  const call = (ToolName, extra = {}) => ({ sessionUpdate: 'tool_call', name: 'call_mcp_tool', kind: 'execute', title: 'MCP Tool ' + ToolName,
    rawInput: { Arguments: {}, ServerName: 'flow', ToolName }, ...extra });
  const allow = c => decide(c, { roots: [], denied: [] }).allow;
  for (const t of TOOLS) { assert.equal(allow(call(t.name)), true, t.name); assert.equal(flowTool(call(t.name)), t.name); }
  assert.equal(decide(call('flow_nodes'), { roots: [], denied: [] }).rule, 3);
  assert.equal(allow(call('不存在的')), false);
  assert.equal(allow(call('flow_nodes', { rawInput: { ServerName: 'other', ToolName: 'flow_nodes' } })), false, '别的 MCP 服务');
  assert.equal(allow(call('flow_nodes', { title: 'MCP Tool jobs' })), false, '标题和 rawInput 不一致');
  assert.equal(allow(call('flow_nodes', { kind: 'edit' })), false);
  assert.equal(allow({ kind: 'execute', title: 'MCP Tool flow_nodes' }), false, '没有 rawInput 的普通命令照旧按规则 4 拒');
  assert.equal(decide({ kind: 'execute', title: 'npm test' }, { roots: [], denied: [] }).rule, 4);
});
test('三份录音中每条授权，与录音次序、kind、规则和结果逐项一致', t => {
  const { root, policy } = paths(t);
  const expected = {
    'agy-allow-read': [['1','other',3,false],['2','read',1,true],['3','execute',4,false]],
    'agy-deny-edit-exec': [['1','other',3,false],['2','execute',4,false]], 'agy-plain-reply': [],
  };
  const recorded = 'C:/Users/tester/AppData/Local/Temp/claude/xxxx/xxxx/scratchpad/agyws/';
  for (const [file, rows] of Object.entries(expected)) {
    const reqs = fs.readFileSync(path.join(__dirname, 'fixtures/acp', file + '.ndjson'), 'utf8').trim().split('\n').map(JSON.parse).filter(r => r.method === 'session/request_permission');
    const actual = reqs.map(r => {
      const call = r.params.toolCall;
      for (const loc of call.locations || []) { assert.ok(loc.path.startsWith(recorded)); loc.path = path.join(root, loc.path.slice(recorded.length)); }
      const d = decide(call, policy);
      return [r.id, d.kind, d.rule, d.allow];
    });
    assert.deepEqual(actual, rows, file);
  }
});

// 12-07 Windows 真机：看板 level 枚举里有空字符串，Gemini 拒收整组函数声明（INVALID_ARGUMENT enum[0] cannot be empty），反重力主控每轮都 400
test('工作流工具的参数定义没有空字符串枚举值（反重力 / Gemini 拒收）', () => {
  const bad = [];
  const walk = (s, at) => {
    if (!s || typeof s !== 'object') return;
    if (Array.isArray(s.enum) && s.enum.some(v => v === '')) bad.push(at);
    for (const [k, v] of Object.entries(s)) walk(v, at + '.' + k);
  };
  for (const tool of TOOLS) walk(tool.inputSchema, tool.name);
  assert.deepEqual(bad, []);
  const create = TOOLS.find(t => t.name === 'board_create');
  assert.ok(create.inputSchema.properties.level.enum.includes('auto'));
});

test('L2-02：acp-policy 自动批准过滤 .env 与密钥等私密文件，仓库内普通文件照常放行', t => {
  const { root, policy } = paths(t);
  for (const secret of ['.env', '.env.local', 'sub/.env.production', 'keys/id_rsa', 'cert.pem', 'tls/server.key']) {
    const d = decide({ kind: 'read', locations: [{ path: path.join(root, secret) }] }, policy);
    assert.equal(d.allow, false, secret + ' 不应自动批准');
    assert.equal(d.rule, 2, secret);
  }
  const ok = decide({ kind: 'read', locations: [{ path: path.join(root, 'src/index.js') }] }, policy);
  assert.equal(ok.allow, true);
  assert.equal(ok.rule, 1);
});
