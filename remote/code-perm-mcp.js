#!/usr/bin/env node
'use strict';
// ============================================================================
// Code 模式 Claude 权限批准桥（MCP stdio，零依赖）：
//   供 `claude -p --permission-prompt-tool mcp__vpsc_perm__approve` 调用。
//   收到 Claude 的权限请求后，通过本机回环 HTTP 回调挂起到 code-session 引擎；
//   用户未点击批准/拒绝前绝不超时自动放行，直到用户决定或本轮被停止。
// ============================================================================
const http = require('node:http');
const readline = require('node:readline');

const TOOL_NAME = 'approve';
const TOOLS = [{
  name: TOOL_NAME,
  description: 'Ask the local Loop Code session UI for permission to execute a tool call.',
  inputSchema: {
    type: 'object',
    properties: {
      tool_name: { type: 'string' },
      input: { type: 'object' },
      tool_use_id: { type: 'string' },
    },
    required: ['tool_name'],
  },
}];

function postCallback(callbackUrl, token, payload) {
  return new Promise((resolve, reject) => {
    const u = new URL(callbackUrl);
    const body = Buffer.from(JSON.stringify(payload));
    const req = http.request({
      ...(callbackUrl === 'http://unix/code-perm'
        ? { socketPath: '/run/vpsc-code-perm.sock' }
        : { host: u.hostname, port: Number(u.port) }),
      path: u.pathname + u.search,
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': body.length,
        'x-code-perm-token': token,
      },
      // 绝不超时自动放行：等待用户批准或父进程终止
      timeout: 0,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let parsed = null;
        try { parsed = JSON.parse(text); } catch { /* 非 JSON 响应 */ }
        if (res.statusCode >= 400 || !parsed) {
          return resolve({ behavior: 'deny', message: parsed?.error || '批准服务返回错误' });
        }
        resolve(parsed);
      });
    });
    req.setTimeout(0);
    req.on('error', () => resolve({ behavior: 'deny', message: '无法连接回环批准服务' }));
    req.end(body);
  });
}

function buildDecision(resp, originalInput) {
  if (resp && resp.behavior === 'allow') {
    return {
      behavior: 'allow',
      updatedInput: resp.updatedInput && typeof resp.updatedInput === 'object' ? resp.updatedInput : (originalInput || {}),
    };
  }
  return {
    behavior: 'deny',
    message: typeof resp?.message === 'string' && resp.message.trim() ? resp.message.trim() : '用户拒绝了此操作',
  };
}

function runServer({
  input = process.stdin,
  output = process.stdout,
  callbackUrl = process.env.VPSC_CODE_PERM_URL || '',
  token = process.env.VPSC_CODE_PERM_TOKEN || '',
  sessionId = process.env.VPSC_CODE_SESSION_ID || '',
  turnN = Number(process.env.VPSC_CODE_TURN_N) || 0,
  requester = postCallback,
} = {}) {
  const write = (msg) => {
    if (!output.destroyed && !output.writableEnded) output.write(JSON.stringify(msg) + '\n');
  };
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let req;
    try { req = JSON.parse(trimmed); } catch { return; }
    if (!req || typeof req !== 'object') return;
    const { id, method, params } = req;
    if (method === 'initialize') {
      return write({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: params?.protocolVersion || '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'vpsc-code-perm', version: '1.0.0' },
        },
      });
    }
    if (method === 'notifications/initialized' || method === 'initialized') return;
    if (method === 'ping') return write({ jsonrpc: '2.0', id, result: {} });
    if (method === 'tools/list') return write({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
    if (method === 'tools/call') {
      const name = params?.name;
      const args = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};
      if (name !== TOOL_NAME) {
        return write({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Unknown tool: ' + name } });
      }
      if (!callbackUrl || !token) {
        const denied = buildDecision({ behavior: 'deny', message: '批准桥未配置回调地址' }, args.input);
        return write({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(denied) }] } });
      }
      const resp = await requester(callbackUrl, token, {
        sessionId,
        turnN,
        toolName: String(args.tool_name || ''),
        input: args.input && typeof args.input === 'object' ? args.input : {},
        toolUseId: typeof args.tool_use_id === 'string' ? args.tool_use_id : '',
      });
      const decision = buildDecision(resp, args.input);
      return write({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: JSON.stringify(decision) }] },
      });
    }
    if (id !== undefined && id !== null) {
      write({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } });
    }
  });
  return { close: () => rl.close() };
}

if (require.main === module) {
  runServer(process.argv[2] === '--box'
    ? JSON.parse(require('node:fs').readFileSync('/run/vpsc-code-perm.json', 'utf8')) : {});
}

module.exports = { TOOL_NAME, TOOLS, buildDecision, postCallback, runServer };
