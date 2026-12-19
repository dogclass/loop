#!/usr/bin/env node
'use strict';
// ============================================================================
// Codex 桥（MCP，stdio）：让 Claude Code / Antigravity 把子任务交给 Codex 做。
//
// Codex 0.172 去掉了自带的 mcp-server，这里包一层官方的非交互模式 codex exec：
//   codex   —— 交给 Codex 一个任务（可带 session_id 接着上一轮聊）
// 零依赖；一次调用 = 一个 codex exec 进程，客户端取消时整组结束。
//
// 注册（控制台「协同」卡片一键做）：
//   { "type": "stdio", "command": "node", "args": ["~/vps-console/codex-mcp.js"] }
// ============================================================================
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const HOME = os.homedir();
const CODEX = [path.join(HOME, '.local/bin/codex'), '/usr/local/bin/codex', '/usr/bin/codex'].find((f) => fs.existsSync(f)) || 'codex';
const SID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// 用控制台里设的「当前 Codex 账号」（~/.config/vpsc/codex-account，见 ai.js）；没设或目录不在就用默认 ~/.codex
function codexHome() {
  try {
    const s = fs.readFileSync(path.join(HOME, '.config/vpsc/codex-account'), 'utf8').trim();
    const d = path.join(HOME, '.codex-' + s);
    if (/^[A-Za-z0-9_-]{1,40}$/.test(s) && s !== 'default' && fs.existsSync(d)) return d;
  } catch { /* 没设过 */ }
  return null;
}
const MAX_MS = 60 * 60e3; // 单次最长 1 小时
const running = new Map(); // 请求 id → 子进程

const TOOLS = [{
  name: 'codex',
  description: '把一个任务交给 OpenAI Codex（另一个编程 agent，用户的 ChatGPT 账号）去做，等它做完返回结果。'
    + '适合：要第二意见的代码审查、独立的小模块实现、换个思路排查 bug。Codex 看不到你的对话，prompt 里要写清楚背景、文件路径和验收标准。'
    + '返回里有 session_id，下次带上它就是在同一个 Codex 会话里接着说。',
  inputSchema: {
    type: 'object',
    properties: {
      prompt: { type: 'string', description: '交给 Codex 的完整任务说明' },
      cwd: { type: 'string', description: '工作目录（绝对路径，要在用户主目录里）；不填 = 当前目录' },
      sandbox: { type: 'string', enum: ['read-only', 'workspace-write'], description: 'read-only：只看不改（审查 / 分析）；workspace-write：允许改工作目录里的文件。默认 read-only' },
      session_id: { type: 'string', description: '接着之前的 Codex 会话说（上次返回的 session_id）' },
      model: { type: 'string', description: '按任务选模型：简单 / 机械的活用快的，复杂设计、难 bug 用最强的；不填 = Codex 默认' },
      effort: { type: 'string', description: '推理强度（low / medium / high / xhigh / max…，看模型支持）；不填 = 模型默认' },
    },
    required: ['prompt'],
  },
}];

// 把当前账号能用的模型写进 model 参数的说明里，Claude 才知道有哪些可选
function withModels() {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(codexHome() || path.join(HOME, '.codex'), 'models_cache.json'), 'utf8'));
    const list = (j.models || []).filter((m) => m.visibility === 'list').slice(0, 12)
      .map((m) => `${m.slug}（${(m.description || '').slice(0, 40)}；强度 ${(m.supported_reasoning_levels || []).map((x) => x.effort || x).join('/')}）`);
    if (!list.length) return TOOLS;
    const t = JSON.parse(JSON.stringify(TOOLS));
    t[0].inputSchema.properties.model.description += '。可选：' + list.join('；');
    return t;
  } catch { return TOOLS; }
}

function pickDir(d) {
  let r;
  try { r = fs.realpathSync(String(d || process.cwd()).replace(/^~(?=\/|$)/, HOME)); } catch { throw new Error('工作目录不存在：' + d); }
  if (r !== HOME && !r.startsWith(HOME + '/')) throw new Error('工作目录要在主目录里：' + r);
  if (!fs.statSync(r).isDirectory()) throw new Error('不是文件夹：' + r);
  return r;
}

function runCodex(id, a) {
  return new Promise((resolve, reject) => {
    const prompt = String(a.prompt || '').trim();
    if (!prompt) return reject(new Error('prompt 不能为空'));
    const cwd = pickDir(a.cwd);
    const sandbox = a.sandbox === 'workspace-write' ? 'workspace-write' : 'read-only';
    const common = ['--json', '--skip-git-repo-check', '-c', `sandbox_mode="${sandbox}"`];
    if (a.model) { if (!/^[\w.:-]{1,60}$/.test(a.model)) return reject(new Error('模型名不对')); common.push('-m', a.model); }
    if (a.effort) { if (!/^[a-z]{2,12}$/.test(a.effort)) return reject(new Error('推理强度不对')); common.push('-c', `model_reasoning_effort="${a.effort}"`); }
    let args;
    if (a.session_id) {
      if (!SID_RE.test(a.session_id)) return reject(new Error('session_id 不对'));
      args = ['exec', 'resume', ...common, a.session_id, prompt];
    } else {
      args = ['exec', ...common, '-C', cwd, prompt];
    }
    const p = spawn(CODEX, args, { windowsHide: true, cwd, stdio: ['ignore', 'pipe', 'pipe'], detached: true, env: { ...process.env, NO_COLOR: '1', ...(codexHome() ? { CODEX_HOME: codexHome() } : {}) } });
    running.set(id, p);
    const out = { sid: a.session_id || '', msgs: [], files: new Set(), cmds: 0, usage: null, err: '' };
    let buf = '', errTail = '';
    const onLine = (l) => {
      let e; try { e = JSON.parse(l); } catch { return; }
      if (e.type === 'thread.started' && e.thread_id) out.sid = e.thread_id;
      else if (e.type === 'item.completed' && e.item) {
        const it = e.item;
        if (it.type === 'agent_message' && it.text) out.msgs.push(it.text);
        else if (it.type === 'command_execution') out.cmds++;
        else if (it.type === 'file_change') for (const c of it.changes || []) if (c.path) out.files.add(c.path);
      } else if (e.type === 'turn.completed') out.usage = e.usage || null;
      else if (e.type === 'turn.failed' || e.type === 'error') out.err = (e.error && e.error.message) || e.message || JSON.stringify(e);
    };
    p.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { onLine(buf.slice(0, i)); buf = buf.slice(i + 1); } });
    p.stderr.on('data', (d) => { errTail = (errTail + d).slice(-2000); });
    const timer = setTimeout(() => { out.err = out.err || '超过 1 小时，已结束'; kill(p); }, MAX_MS);
    p.on('error', (e) => { clearTimeout(timer); running.delete(id); reject(new Error('启动 codex 失败：' + e.message)); });
    // 'exit' 时输出管道里可能还有没读完的最后几行（回复、用量）：等两个管道读完再汇总；
    // 孙进程占着管道不放时最多再等 2 秒，不能让整次调用卡住
    p.on('exit', (code, sig) => {
      clearTimeout(timer); running.delete(id);
      let left = 2, finished = false;
      const fin = () => { if (finished) return; finished = true; clearTimeout(cap); finish(code, sig); };
      const cap = setTimeout(fin, 2000);
      for (const s of [p.stdout, p.stderr]) {
        if (s.readableEnded || s.destroyed) { if (!--left) fin(); } else s.once('close', () => { if (!--left) fin(); });
      }
    });
    function finish(code, sig) {
      if (buf) onLine(buf);
      const lines = [];
      lines.push(out.msgs.length ? out.msgs[out.msgs.length - 1] : '（Codex 没有给出回复）');
      const meta = [];
      if (out.files.size) meta.push('改过的文件：' + [...out.files].join('、'));
      if (out.cmds) meta.push(`执行了 ${out.cmds} 条命令`);
      if (out.sid) meta.push('session_id: ' + out.sid);
      if (out.usage) meta.push(`tokens: 输入 ${out.usage.input_tokens || 0}（缓存 ${out.usage.cached_input_tokens || 0}）/ 输出 ${out.usage.output_tokens || 0}`);
      const failed = code !== 0 || out.err;
      if (failed) meta.push('出错：' + (out.err || (sig ? '被结束（' + sig + '）' : `退出码 ${code}`) + (errTail.trim() ? '\n' + errTail.trim().split('\n').slice(-5).join('\n') : '')));
      if (/not logged in|login|auth/i.test(errTail) && failed) meta.push('提示：VPS 上的 Codex 可能没登录，在终端里运行 codex login');
      resolve({ content: [{ type: 'text', text: lines.join('\n') + '\n\n---\n' + meta.join('\n') }], isError: Boolean(failed && !out.msgs.length) });
    }
  });
}
function kill(p) { try { process.kill(-p.pid, 'SIGTERM'); } catch { /* 已退出 */ } setTimeout(() => { try { process.kill(-p.pid, 'SIGKILL'); } catch { /* 已退出 */ } }, 3000).unref(); }

// ---------------------------------------------------------------- JSON-RPC over stdio（一行一条）
function reply(id, result, error) {
  process.stdout.write(JSON.stringify(error ? { jsonrpc: '2.0', id, error } : { jsonrpc: '2.0', id, result }) + '\n');
}
async function handle(m) {
  const { id, method } = m;
  const params = m.params && typeof m.params === 'object' ? m.params : {}; // params: null 时取 requestId 会抛出
  if (method === 'notifications/cancelled') { const p = running.get(params.requestId); if (p) kill(p); return; }
  if (id === undefined) return; // 其它通知不用回
  try {
    if (method === 'initialize') {
      return reply(id, { protocolVersion: params.protocolVersion || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'vpsc-codex', version: '1.0.0' } });
    }
    if (method === 'ping') return reply(id, {});
    if (method === 'tools/list') return reply(id, { tools: withModels() });
    if (method === 'tools/call') {
      if (params.name !== 'codex') return reply(id, null, { code: -32602, message: '没有这个工具：' + params.name });
      try { return reply(id, await runCodex(id, params.arguments || {})); } catch (e) { return reply(id, { content: [{ type: 'text', text: e.message }], isError: true }); }
    }
    if (method === 'resources/list') return reply(id, { resources: [] });
    if (method === 'prompts/list') return reply(id, { prompts: [] });
    return reply(id, null, { code: -32601, message: 'Method not found: ' + method });
  } catch (e) { return reply(id, null, { code: -32603, message: e.message }); }
}
module.exports = { TOOLS };

if (require.main === module) {
  let inBuf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d) => {
    inBuf += d;
    let i;
    while ((i = inBuf.indexOf('\n')) >= 0) {
      const l = inBuf.slice(0, i).trim(); inBuf = inBuf.slice(i + 1);
      if (!l) continue;
      let m; try { m = JSON.parse(l); } catch { continue; }
      if (!m || typeof m !== 'object') continue; // "null"、数字：解构会抛出，未处理的拒绝会让整个桥退出
      handle(m);
    }
  });
  process.stdin.on('end', () => { for (const p of running.values()) kill(p); setTimeout(() => process.exit(0), 200); });
  for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => { for (const p of running.values()) kill(p); process.exit(0); });
}
