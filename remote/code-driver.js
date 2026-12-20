'use strict';
// ============================================================================
// Code 模式共享执行驱动（零依赖）：
//   供本机会话（remote/code-session.js）与节点会话（local/node-code-session.js）共用。
//   - 三家执行者驱动：Claude（stream-json + --permission-prompt-tool MCP 桥）、
//                     反重力（ACP 协议 + session/request_permission）、
//                     Codex（app-server JSON-RPC 协议 + 批准请求）
//   - 四档权限映射与版本探测：ask / auto-edit / auto / plan（绝不提供「全部放开」）
//   - 思考强度校验、Claude 默认内置工具探测（原生任务清单）、/context 分项解析
// ============================================================================
const childProcess = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { StringDecoder } = require('node:string_decoder');

const platform = require('./platform/index.js');
const { capsOf, dropClaudeSession, dropGatewayEnv } = require('./executor-caps.js');
const { isPrivatePath } = require('./actions.js');
const { accountHome } = require('./node-proto.js');
const { agyEnv, executable: accountCliExecutable } = require('./platform/account-cli.js');
const { open: openAcp, connect: connectAcp } = require('./acp-client.js');
const { open: openCodex } = require('./code-codex.js');
const picker = require('./flow-chat-pick.js');
const { redactStyle } = require('./flow-private-output.js');
const { readJson, writeJson } = require('./jsonfile.js');
const writeGate = require('./code-write-gate.js');

const NON_CLAUDE_BREAKDOWN_REASON = '这家 CLI 不提供按来源的分项';
const CLAUDE_TASK_TOOLS = ['TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet'];
const CLAUDE_TASK_TOOL_SET = new Set(CLAUDE_TASK_TOOLS);
const MODEL_RE = /^[\w.:\[\]\/-]{1,100}$/;
const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|svg)$/i;
const FORBIDDEN_PERM_MODES = new Set(['bypass', 'bypasspermissions', 'dangerously-skip-permissions', 'full', 'yolo', 'all', 'unrestricted']);
const VALID_PERM_MODES = ['ask', 'auto-edit', 'auto', 'plan'];
const MUTATING_CLAUDE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'Bash', 'NotebookDelete']);
const EDIT_CLAUDE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

// 驱动表按 key 查找，不在代码里写执行者名称特判（符合 executor-caps-ratchet）
const DRIVERS = Object.assign(Object.create(null), {
  claude: { id: 'claude', protocol: 'claude-stream', name: 'Claude Code', terminal: true },
  agy: { id: 'agy', protocol: 'acp', name: '反重力', terminal: false },
  // promptsDir：没有列命令接口、只能读提示词文件的家（相对 HOME），§6c 标「来自文件」
  codex: { id: 'codex', protocol: 'codex-app-server', name: 'Codex', terminal: false, promptsDir: ['.codex', 'prompts'] },
});

// 思考强度（12-09 本机实测；Codex 12-11 按 0.177.3 实测补 max / ultra / persistent：6.x 都有 max / ultra，persistent 只有 gpt-6.3-astra，
// 某个模型没有的档由界面按模型清单过滤，这里只挡拼写错的）
const EFFORTS = Object.assign(Object.create(null), {
  claude: ['low', 'medium', 'high', 'xhigh', 'max'],
  codex: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'],
  agy: ['low', 'medium', 'high', 'xhigh', 'max'],
});

const fault = (status, message, extra) => Object.assign(new Error(message), { status, ...extra });

// 按字节找 LF，完整一行再解码。残行按需扩容，避免跨块的中文损坏或每块重扫整行。
const LINE_LIMIT = 16 * 1024 * 1024;
const LINE_ERROR = '执行者输出单行超过 16 MiB，已停止读取';
function readCliLines(stream, onLine, onOverflow) {
  let tail = Buffer.alloc(0), used = 0, stopped = false;
  stream?.on('data', data => {
    const block = Buffer.isBuffer(data) ? data : Buffer.from(data);
    for (let start = 0; !stopped && start < block.length;) {
      const lf = block.indexOf(10, start);
      const end = lf < 0 ? block.length : lf;
      const size = used + end - start;
      if (size > LINE_LIMIT) {
        stopped = true;
        tail = null;
        return onOverflow(LINE_ERROR);
      }
      if (!used && lf >= 0) {
        onLine(block.toString('utf8', start, end));
      } else {
        if (size > tail.length) {
          const next = Buffer.allocUnsafe(Math.min(LINE_LIMIT, Math.max(4096, size, 2 * tail.length)));
          tail.copy(next, 0, 0, used);
          tail = next;
        }
        block.copy(tail, used, start, end);
        used = size;
        if (lf < 0) break;
        used = 0;
        onLine(tail.toString('utf8', 0, size));
      }
      start = end + 1;
    }
  });
  return () => {
    if (stopped) return;
    stopped = true;
    if (used) onLine(tail.toString('utf8', 0, used));
    tail = null;
  };
}

// 官方 CLI 续接会话时报告会话不存在的错误特征（与 local/node-work.js 保持一致）
function isSessionMissingError(text) {
  const s = String(text || '');
  return /(?:session|thread|conversation).*(?:not found|no longer exists|does not exist|missing)|(?:no|unknown|missing|invalid)\s+(?:conversation|session|thread)|could not find\s+(?:session|thread|conversation)/i.test(s);
}

function classifyTool(toolName, input = {}) {
  const raw = String(toolName || '');
  const lower = raw.toLowerCase();
  if (CLAUDE_TASK_TOOL_SET.has(raw)) {
    return { kind: 'todo', activity: 'tool', label: '正在更新任务清单' };
  }
  if (raw.startsWith('mcp__')) {
    const parts = raw.slice(5).split('__');
    const server = parts[0] || 'mcp';
    return { kind: 'mcp', mcpServer: server, activity: 'tool', label: '正在调用 ' + server };
  }
  if (raw.startsWith('mcp_')) {
    const parts = raw.slice(4).split('_');
    const server = parts[0] || 'mcp';
    return { kind: 'mcp', mcpServer: server, activity: 'tool', label: '正在调用 ' + server };
  }
  if (['write', 'write_file', 'create_file'].includes(lower)) {
    return { kind: 'create', activity: 'editing', label: '正在编辑' };
  }
  if (['edit', 'multiedit', 'notebookedit', 'edit_file', 'replace_file_content', 'multi_replace_file_content', 'file_change', 'filechange', 'apply_patch'].includes(lower)) {
    return { kind: 'edit', activity: 'editing', label: '正在编辑' };
  }
  if (['read', 'read_file', 'view_file', 'grep', 'glob', 'grep_search', 'find_by_name', 'list_dir', 'readfile', 'fileread', 'search'].includes(lower)) {
    return { kind: 'read', activity: 'reading', label: '正在读取' };
  }
  if (['bash', 'run_command', 'command_execution', 'commandexecution', 'execute', 'shell'].includes(lower)) {
    return { kind: 'run', activity: 'running', label: '正在运行命令' };
  }
  if (input && typeof input === 'object' && (input.command || input.CommandLine)) {
    return { kind: 'run', activity: 'running', label: '正在运行命令' };
  }
  return { kind: 'other', activity: 'tool', label: '正在执行步骤' };
}

// 一次权限申请原文若不完整或另外要求关闭隔离，显示一段命令不能代替核实整步操作。
function approvalFlags(input) {
  const flags = {};
  if (!input || typeof input !== 'object') return flags;
  for (const key of Object.keys(input)) {
    if (!input[key]) continue;
    // 三家协议的字段分别可能用大写开头、驼峰或下划线。
    const name = key.replace(/_/g, '').toLowerCase();
    if (/^(?:is|command)?truncated$/.test(name)) flags.truncated = true;
    if (name === 'runinbackground' || name === 'background') flags.background = true;
    if (name === 'disablesandbox' || name === 'dangerouslydisablesandbox') flags.disableSandbox = true;
  }
  return flags;
}

// 工具结果转成纯文本（三家格式不同：字符串 / 内容块数组 / 带 content 的对象），交给会话截短打码后存进步骤
function toolOutputText(v, depth = 0) {
  if (v == null || depth > 4) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (Array.isArray(v)) return v.map((x) => toolOutputText(x, depth + 1)).filter(Boolean).join('\n').slice(0, 40000);
  if (typeof v === 'object') {
    if (typeof v.text === 'string') return v.text;
    if (v.type === 'image' || v.type === 'resource_link') return '[' + (v.type === 'image' ? '图片' : '资源') + ']';
    if (v.content !== undefined) return toolOutputText(v.content, depth + 1);
    if (v.output !== undefined) return toolOutputText(v.output, depth + 1);
    try { return JSON.stringify(v).slice(0, 40000); } catch { return ''; }
  }
  return '';
}

// 步骤展开要看的东西（CM 第 49–61 批）：MCP 参数、读取的行范围、命令是否放到后台
function stepExtras(kind, input, redact = (x) => x) {
  if (!input || typeof input !== 'object') return {};
  if (kind === 'mcp') {
    let j = '';
    try { j = JSON.stringify(input, null, 1); } catch { j = ''; }
    return j && j !== '{}' ? { input: redact(j).slice(0, 1500) } : {};
  }
  if (kind === 'read') {
    const from = Number(input.offset ?? input.start_line ?? input.startLine ?? input.StartLine);
    const lim = Number(input.limit), end = Number(input.end_line ?? input.endLine ?? input.EndLine);
    if (!Number.isSafeInteger(from) || from < 0) return {};
    const to = Number.isSafeInteger(end) && end >= from ? end : (Number.isSafeInteger(lim) && lim > 0 ? Math.max(from, 1) + lim - 1 : 0);
    return { range: { from: Math.max(from, 1), ...(to && { to }) } };
  }
  if (kind === 'run' && (input.run_in_background === true || input.background === true)) return { background: true };
  return {};
}

// §6c：各家 CLI 报的 / 命令清单整理成统一格式 {name, desc?, src}；src：cli / skill / plugin / mcp / file
const CMD_MAX = 400;
function cmdName(x) { return String((x && typeof x === 'object' ? x.name : x) || '').trim().replace(/^\//, '').slice(0, 120); }
function cmdSrc(name, skillSet) {
  if (/^mcp__/.test(name)) return 'mcp';
  if (skillSet.has(name)) return 'skill';
  if (name.includes(':')) return 'plugin';
  return 'cli';
}
function claudeCommandList(e) {
  const skills = Array.isArray(e?.skills) ? e.skills : [];
  const skillSet = new Set(skills.map(cmdName).filter(Boolean));
  const seen = new Set(), commands = [];
  const add = (x, src) => {
    const name = cmdName(x);
    if (!name || seen.has(name) || commands.length >= CMD_MAX) return;
    seen.add(name);
    const desc = x && typeof x === 'object' && (x.description || x.desc) ? String(x.description || x.desc).slice(0, 200) : '';
    commands.push({ name, ...(desc && { desc }), src: src || cmdSrc(name, skillSet) });
  };
  for (const x of Array.isArray(e?.slash_commands) ? e.slash_commands : []) add(x);
  for (const x of skills) add(x, 'skill');
  const term = (Array.isArray(e?.terminal_slash_commands) ? e.terminal_slash_commands : []).map(cmdName).filter((n) => n && !seen.has(n)).slice(0, 100);
  const plugins = (Array.isArray(e?.plugins) ? e.plugins : []).map((p) => cmdName(p)).filter(Boolean).slice(0, 100);
  return { commands, termCommands: term, plugins };
}
function acpCommandList(list) {
  return (Array.isArray(list) ? list : []).slice(0, CMD_MAX).map((c) => {
    const name = cmdName(c);
    return name ? { name, ...(c.description && { desc: String(c.description).slice(0, 200) }), src: 'cli' } : null;
  }).filter(Boolean);
}

// 图片附件：会话把图片存在本机文件里，ctx.images = [{ path, mime, name }]；这里读成 base64 交给各家
const IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
function loadTurnImages(images) {
  return (Array.isArray(images) ? images : []).map((im) => {
    if (!im || !IMAGE_MIMES.has(im.mime)) throw fault(400, '图片格式不支持：' + (im && im.name || ''));
    let data;
    try { data = fs.readFileSync(im.path).toString('base64'); } catch { throw fault(400, '图片文件不见了：' + (im.name || path.basename(String(im.path)))); }
    return { ...im, data };
  });
}

const FILE_FIELDS = ['file_path', 'notebook_path', 'notebookPath', 'path', 'Path', 'TargetFile', 'filePath', 'AbsolutePath', 'target_file', 'file'];
const MOVE_FIELDS = ['move_path', 'movePath'];
const CWD_FIELDS = ['Cwd', 'cwd', 'WorkingDirectory', 'workingDirectory', 'working_directory'];
const CMD_FIELDS = ['CommandLine', 'commandLine', 'command_line', 'command'];
function extractFilePaths(input) {
  if (!input || typeof input !== 'object') return [];
  const out = [];
  const addField = (val) => {
    if (val === undefined || val === null || val === '') return;
    if (typeof val === 'string') out.push(val.trim());
    else out.push('');
  };
  for (const k of FILE_FIELDS) addField(input[k]);
  for (const k of MOVE_FIELDS) addField(input[k]);
  if (input.kind && typeof input.kind === 'object') {
    for (const k of MOVE_FIELDS) addField(input.kind[k]);
  }
  return out;
}
function extractFilePath(input) {
  if (!input || typeof input !== 'object') return '';
  for (const k of FILE_FIELDS) {
    if (typeof input[k] === 'string' && input[k].trim()) return input[k].trim();
  }
  return '';
}

// 仅标记卡片没有展示全的情况。原始请求里的位置、文件和命令不能与展示采用的那一份相冲突。
function approvalMismatch(input, cwd, file, command) {
  if (!input || typeof input !== 'object') return false;
  return Boolean(input.unverified || input.grantRoot || input.grant_root || input.additionalPermissions ||
    input.additional_permissions || input.movePath || input.move_path || input.kind?.movePath ||
    input.kind?.move_path || input.type === 'move' || input.type === 'rename') ||
    CWD_FIELDS.some(k => input[k] && input[k] !== cwd) ||
    CMD_FIELDS.some(k => input[k] && input[k] !== command) ||
    FILE_FIELDS.some(k => input[k] && (!file || typeof input[k] !== 'string' || input[k] !== input[k].trim() ||
      input[k].split(/[\\/]/).includes('..') || path.resolve(cwd, input[k]) !== path.resolve(cwd, file)));
}

// 自动改文件档的附加参数校验：放行仓库内正常编辑与重命名，拦截越界目录、附加权限、命令行或路径穿越。
function autoEditMismatch(input, cwd) {
  if (!input || typeof input !== 'object') return false;
  if (input.unverified || input.grantRoot || input.grant_root || input.additionalPermissions || input.additional_permissions) return true;
  const flags = approvalFlags(input);
  if (flags.truncated || flags.background || flags.disableSandbox) return true;
  if (CWD_FIELDS.some(k => input[k] && input[k] !== cwd)) return true;
  if (CMD_FIELDS.some(k => Boolean(input[k]))) return true;
  const badPath = (v) => v !== undefined && v !== null && v !== '' &&
    (typeof v !== 'string' || v !== v.trim() || v.split(/[\\/]/).includes('..'));
  if (FILE_FIELDS.some(k => badPath(input[k])) || MOVE_FIELDS.some(k => badPath(input[k]))) return true;
  if (input.kind && typeof input.kind === 'object' && MOVE_FIELDS.some(k => badPath(input.kind[k]))) return true;
  return false;
}

// 执行者可能会展开主目录或环境变量，不能按项目里同名的普通子目录授权。
function hasPathExpansion(file) {
  return /^(?:\.[\\/]+)*(?:[~$]|%[^%\\/]+%)/.test(file.trimStart());
}

function isPathInsideCwd(file, cwd, execCwd = cwd) {
  if (typeof file !== 'string' || !file.trim() || file.includes('\0') || hasPathExpansion(file)) return false;
  try {
    if (!path.isAbsolute(execCwd)) return false;
    const abs = path.resolve(execCwd, file);
    if (!platform.inside(abs, cwd) || abs === cwd) return false;
    const rel = path.relative(platform.canonical(cwd), platform.canonical(abs)).split(path.sep).join('/');
    if (!rel || rel.startsWith('..') || rel.split('/').some((seg) => /^\.git$/i.test(seg))) return false;
    const origRel = path.relative(cwd, abs).split(path.sep).join('/');
    if (isPrivatePath(rel) || (origRel && isPrivatePath(origRel))) return false;
    return true;
  } catch {
    return false;
  }
}

function relToCwd(filePath, cwd) {
  if (!filePath) return '';
  try {
    const abs = path.isAbsolute(filePath) ? filePath : path.resolve(cwd, filePath);
    if (platform.inside(abs, cwd) && abs !== cwd) {
      return path.relative(cwd, abs).split(path.sep).join('/');
    }
  } catch { /* 非法路径按原值返回 */ }
  return filePath.replace(/\\/g, '/');
}

function extractCodexApprovalFiles(params) {
  if (!params || typeof params !== 'object') return [];
  const out = [];
  const collectChanges = (changes) => {
    if (!changes) return;
    if (Array.isArray(changes)) {
      for (const c of changes) {
        const ps = extractFilePaths(c);
        if (ps.length) out.push(...ps);
        else out.push('');
      }
      return;
    }
    if (typeof changes === 'object') {
      for (const [k, v] of Object.entries(changes)) {
        out.push(typeof k === 'string' ? k.trim() : '');
        out.push(...extractFilePaths(v));
      }
      return;
    }
    out.push('');
  };
  collectChanges(params.changes);
  collectChanges(params.fileChanges);
  out.push(...extractFilePaths(params));
  return out;
}

function parseTokenCount(numStr, unitStr) {
  const n = Number(numStr);
  if (!Number.isFinite(n)) return NaN;
  const u = (unitStr || '').toLowerCase();
  return Math.round(n * (u === 'm' ? 1e6 : u === 'k' ? 1e3 : 1));
}

// 解析 Claude /context 非交互模式输出的 Markdown 报告（**Tokens:** + Estimated usage by category 表）
// 拿不到标准结构一律返回 null，绝不估算假数字
function parseContextReport(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  const totalMatch = /\*{0,2}Tokens:\*{0,2}\s*(\d+(?:\.\d+)?)\s*([kKmM])?\s*\/\s*(\d+(?:\.\d+)?)\s*([kKmM])?(?:\s*\(\s*(\d+(?:\.\d+)?)%\s*\))?/i.exec(text);
  const used = totalMatch ? parseTokenCount(totalMatch[1], totalMatch[2]) : 0;
  const max = totalMatch ? parseTokenCount(totalMatch[3], totalMatch[4]) : 0;

  const labels = [
    ['deferred', /system\s*tools\s*\(\s*deferred\s*\)|deferred|lazy|延迟加载/i, '系统工具（延迟加载）'],
    ['systemPrompt', /system\s*prompt|系统提示词/i, '系统提示词'],
    ['systemTools', /system\s*tools|系统工具/i, '系统工具'],
    ['mcpInstructions', /mcp.*instructions|mcp\s*服务器指令/i, 'MCP 服务器指令'],
    ['mcpTools', /mcp\s*tools|mcp\s*工具/i, 'MCP 工具'],
    ['memoryFiles', /memory\s*files?|记忆文件/i, '记忆文件'],
    ['skills', /skills?|技能/i, 'Skills'],
    ['messages', /messages?|消息/i, '消息'],
    ['freeSpace', /free\s*space|可用空间/i, '可用空间'],
    ['autocompact', /autocompact|自动压缩/i, '自动压缩缓冲区'],
  ];

  const rawLines = text.split(/\r?\n/);
  const catStart = rawLines.findIndex((l) => /estimated\s+usage\s+by\s+category/i.test(l));
  let scanLines = rawLines;
  if (catStart >= 0) {
    let catEnd = rawLines.length;
    for (let i = catStart + 1; i < rawLines.length; i++) {
      if (/^\s*#{1,6}\s+/.test(rawLines[i])) { catEnd = i; break; }
    }
    scanLines = rawLines.slice(catStart + 1, catEnd);
  }

  const items = [];
  const seen = new Set();
  for (const line of scanLines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('|') && trimmed.includes('|')) {
      const cells = trimmed.replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
      if (cells.length >= 2 && !cells.every((c) => /^:?-+:?$/.test(c))) {
        const hit = labels.find(([, re]) => re.test(cells[0]));
        if (!hit || seen.has(hit[0])) continue;
        const tokM = /^(\d+(?:\.\d+)?)\s*([kKmM])?(?:\s*tokens?)?$/i.exec(cells[1]);
        if (!tokM) continue;
        const tokens = parseTokenCount(tokM[1], tokM[2]);
        if (!Number.isFinite(tokens)) continue;
        const pctMatch = cells[2] ? /(\d+(?:\.\d+)?)%/.exec(cells[2]) : /(\d+(?:\.\d+)?)%/.exec(trimmed);
        seen.add(hit[0]);
        items.push({ id: hit[0], label: hit[2], tokens, ...(pctMatch && { pct: Number(pctMatch[1]) }) });
        continue;
      }
    }
    const numMatch = /(\d+(?:\.\d+)?)\s*([kKmM])?\s*tokens?/i.exec(line) || /(\d+(?:\.\d+)?)\s*([kKmM])?\s*\(\s*(\d+(?:\.\d+)?)%\s*\)/.exec(line);
    if (!numMatch) continue;
    const tokens = parseTokenCount(numMatch[1], numMatch[2]);
    if (!Number.isFinite(tokens)) continue;
    const pctMatch = /(\d+(?:\.\d+)?)%/.exec(line);
    const hit = labels.find(([, re]) => re.test(line));
    if (!hit || seen.has(hit[0])) continue;
    seen.add(hit[0]);
    items.push({ id: hit[0], label: hit[2], tokens, ...(pctMatch && { pct: Number(pctMatch[1]) }) });
  }
  if (items.length < 2) return null;
  return { breakdown: items, mcpTools: parseMcpToolTable(rawLines), ...(used > 0 && { used }), ...(max > 0 && { max }) };
}

// /context 报告里「### MCP Tools」明细表：按表头认列（Tool / Server / Tokens），只按服务器列的旧格式也收。
// 没有这张表（没加载 MCP 工具，或走延迟加载不占上下文）返回 null；数字都是 CLI 报的，不补不估。
const MAX_MCP_TOOL_ROWS = 300;
function parseMcpToolTable(lines) {
  const at = lines.findIndex((l) => /^\s*#{1,6}\s*MCP\s+tools\s*$/i.test(l));
  if (at < 0) return null;
  let col = null;
  const rows = [];
  for (let i = at + 1; i < lines.length; i++) {
    const t = lines[i].trim();
    if (/^#{1,6}\s+/.test(t)) break;
    if (!t.startsWith('|')) continue;
    const cells = t.replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
    if (cells.every((c) => /^:?-+:?$/.test(c))) continue;
    if (!col) {
      const find = (re) => cells.findIndex((c) => re.test(c));
      col = { tool: find(/^tools?$/i), server: find(/^server$/i), tokens: find(/^tokens?$/i) };
      if (col.tokens < 0 || (col.tool < 0 && col.server < 0)) return null;
      continue;
    }
    const tokM = /^~?\s*(\d+(?:\.\d+)?)\s*([kKmM])?(?:\s*tokens?)?$/i.exec(cells[col.tokens] || '');
    if (!tokM) continue;
    const tokens = parseTokenCount(tokM[1], tokM[2]);
    if (!Number.isFinite(tokens)) continue;
    const tool = col.tool >= 0 ? String(cells[col.tool] || '').slice(0, 160) : '';
    const server = col.server >= 0 ? String(cells[col.server] || '').slice(0, 120) : '';
    if (!tool && !server) continue;
    rows.push({ ...(tool && { tool }), ...(server && { server }), tokens });
    if (rows.length >= MAX_MCP_TOOL_ROWS) break;
  }
  return rows.sort((a, b) => b.tokens - a.tokens);
}

function parseContextBreakdown(text) {
  return parseContextReport(text)?.breakdown || null;
}

function defaultContextMax(protocol, model, existingMax) {
  if (existingMax && Number.isFinite(existingMax) && existingMax > 0) return existingMax;
  if (protocol === 'claude-stream') return /\[1m\]/i.test(model || '') ? 1000000 : 200000;
  if (protocol === 'acp') return 1048576;
  if (protocol === 'codex-app-server') return 200000;
  return 0;
}

function isExecSpec(b) {
  return Boolean(b && typeof b === 'object' && typeof b.cmd === 'string' && b.cmd);
}

function binKeyOf(bin) {
  if (isExecSpec(bin)) return JSON.stringify([bin.cmd, Array.isArray(bin.args) ? bin.args : []]);
  return String(bin || '');
}

// 仅在 --mode 选项那一行的取值列表里认 auto / turbo，绝不在整段 --help 里模糊搜索
function parseAgyHelpModes(helpText) {
  if (typeof helpText !== 'string' || !helpText) return { found: false, modes: [], supportsAuto: false, supportsTurbo: false };
  const m = /(?:^|\n)[ \t]*(?:-[A-Za-z],[ \t]*)?--mode\b([^\n]*)/.exec(helpText);
  if (!m) return { found: false, modes: [], supportsAuto: false, supportsTurbo: false };
  const line = m[1];
  const bracketed = /[([{]([^)\]}]+)[)\]}]/.exec(line);
  let tokens = [];
  if (bracketed) {
    tokens = bracketed[1].split(/[,|/;\s]+/).map((t) => t.trim().toLowerCase()).filter(Boolean);
  } else {
    const afterArg = line.replace(/^\s*(?:=\s*)?(?:<[^>]+>|\[[^\]]+\])?\s*/, '');
    if (/[,|]/.test(afterArg)) {
      tokens = afterArg.split(/[,|/;\s:]+/).map((t) => t.trim().toLowerCase()).filter(Boolean);
    }
  }
  const known = new Set(['default', 'accept-edits', 'auto', 'turbo', 'plan']);
  const modes = [...new Set(tokens.filter((t) => known.has(t)))];
  if (!modes.length) return { found: false, modes: [], supportsAuto: false, supportsTurbo: false };
  return {
    found: true,
    modes,
    supportsAuto: modes.includes('auto'),
    supportsTurbo: modes.includes('turbo'),
  };
}

function extractToolResultText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((b) => (typeof b === 'string' ? b : (typeof b?.text === 'string' ? b.text : ''))).join('\n');
  }
  return '';
}

function dirExists(dir) {
  try { return fs.statSync(dir).isDirectory(); } catch { return false; }
}

function waitExit(p) {
  if (!p || p.exitCode !== null || p.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => { p.once('exit', resolve); p.once('error', resolve); });
}

// 只让被停止的这一轮退出等待。别的会话可能还在等同一次探测。
async function waitStartup(promise, signal) {
  if (!signal) return promise;
  let cancel;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      cancel = () => reject(signal.reason);
      if (signal.aborted) cancel();
      else signal.addEventListener('abort', cancel, { once: true });
    })]);
  } finally { signal.removeEventListener('abort', cancel); }
}

function createCodeDriver({
  HOME = os.homedir(),
  CONF_DIR = '',
  bins = {},
  getBins = null,
  cliCaps = null,
  platformName = process.platform,
  spawn = childProcess.spawn,
  execFileSync = childProcess.execFileSync,
  killTree = platform.killTree,
  accountExecutable = null,
  localAppData = process.env.LOCALAPPDATA || '',
  redact = redactStyle,
  usage = null,
  acpRetryDelay = 1500,
  acpTimeout,
  acpMaxTimeout,
  baseEnv = null,
  permSocket = '', // Linux 执行节点每轮独享的 Unix 套接字，不开放宿主回环网络
  now = Date.now,
  probeCacheFile = '', // 慢探测结果落盘位置；不给就只在内存里缓存（与以前一样）
} = {}) {
  const WIN = platformName === 'win32';
  const resolveAccountExe = accountExecutable || ((tool, home, conf) => (
    platformName === process.platform ? platform.accountExecutable(tool, home, conf) : accountCliExecutable(tool, home, conf, WIN)
  ));

  const probeCache = new Map();
  const acpProbeInflight = new Map();
  const defaultToolsCache = new Map();
  const defaultToolsInflight = new Map();
  const ctxProcs = new Map();
  const activeProbeProcs = new Set();
  const permHandlers = new Map(); // token -> { sessionId, fn }
  const gateHandlers = new Map(); // 写闸门钩子令牌（只能等闸门，不能批准任何操作）-> { sessionId, fn }
  let closed = false;

  // 慢探测（Claude 默认工具、反重力 ACP 模式，各要 5 秒上下）结果落盘：重启后先用盘上的，后台再探一次刷新。
  // 只存成功结果；程序文件大小 / 修改时间或版本任何一项对不上就当没有，照旧等探测
  let diskProbes = null; // 懒读一次：键 -> { stamp, version, value, at }
  const diskRefreshed = new Set(); // 每个执行者每进程只后台复探一次
  const DISK_PROBE_MAX = 32;

  function binStamp(bin) {
    const files = isExecSpec(bin) ? [bin.cmd, ...(Array.isArray(bin.args) ? bin.args : [])] : [bin];
    const parts = [];
    for (let i = 0; i < files.length; i++) {
      let st = null;
      try { st = fs.statSync(String(files[i] || '')); } catch { /* 参数不一定是文件 */ }
      if (st?.isFile()) parts.push(`${st.size}:${st.mtimeMs}`);
      else if (i === 0) return ''; // 主程序查不到就不用盘上的结果
      else parts.push('-');
    }
    return parts.join('|');
  }

  function diskProbeKey(executor, bin) { return executor + ' ' + binKeyOf(bin); }

  function diskEntries() {
    if (diskProbes) return diskProbes;
    const raw = readJson(probeCacheFile, null); // 没有 / 坏了一律当空
    const ent = raw && raw.v === 1 && raw.entries && typeof raw.entries === 'object' && !Array.isArray(raw.entries) ? raw.entries : {};
    diskProbes = new Map(Object.entries(ent));
    return diskProbes;
  }

  function diskProbeGet(executor, bin, stamp, version) {
    if (!probeCacheFile || !stamp) return null;
    const e = diskEntries().get(diskProbeKey(executor, bin));
    if (!e || typeof e !== 'object' || e.stamp !== stamp || e.version !== String(version || '')) return null;
    return e.value && typeof e.value === 'object' ? e.value : null;
  }

  function diskProbePut(executor, bin, stamp, version, value) {
    if (!probeCacheFile || !stamp || closed) return;
    const map = diskEntries();
    const k = diskProbeKey(executor, bin), old = map.get(k);
    if (old && old.stamp === stamp && old.version === String(version || '') && JSON.stringify(old.value) === JSON.stringify(value)) return; // 没变不重写（真会话每轮都会报一次）
    map.delete(k); // 挪到末尾，超量时先丢最早的
    map.set(k, { stamp, version: String(version || ''), value, at: Date.now() });
    while (map.size > DISK_PROBE_MAX) map.delete(map.keys().next().value);
    try { fs.mkdirSync(path.dirname(probeCacheFile), { recursive: true }); } catch { /* 写不了就只留内存 */ }
    writeJson(probeCacheFile, { v: 1, entries: Object.fromEntries(map) });
  }

  function refreshInBackground(executor, bin, run) {
    const k = diskProbeKey(executor, bin);
    if (diskRefreshed.has(k) || closed) return;
    diskRefreshed.add(k);
    Promise.resolve().then(run).catch(() => { /* 后台复探失败不影响已给出的结果 */ });
  }

  function killProc(p) {
    if (!p) return;
    try {
      if (p.pid > 0) killTree(p.pid);
      else p.kill?.();
    } catch { /* 进程可能已退出 */ }
  }

  function cancelContextProbe(sessionId) {
    const entry = ctxProcs.get(sessionId);
    if (!entry) return;
    entry.cancelled = true;
    ctxProcs.delete(sessionId);
    if (entry.timer) clearTimeout(entry.timer);
    if (entry.proc) killProc(entry.proc);
  }

  // ---------------------------------------------------------------- 回环权限桥 HTTP 服务（供 Claude --permission-prompt-tool）
  let permServer = null;
  let permUrl = '';
  let permStarting = null;

  function findPermEntry(tok, map = permHandlers) {
    if (!/^[0-9a-f]{48}$/.test(tok)) return null;
    const tokBuf = Buffer.from(tok);
    let matched = null;
    for (const [k, entry] of map.entries()) {
      const keyBuf = Buffer.from(k);
      if (keyBuf.length === tokBuf.length && crypto.timingSafeEqual(tokBuf, keyBuf)) {
        matched = { token: k, ...entry };
      }
    }
    return matched;
  }

  async function ensurePermServer() {
    if (permUrl) return permUrl;
    if (permStarting) return permStarting;
    permStarting = new Promise((resolve, reject) => {
      const srv = http.createServer((req, res) => {
        if (req.method === 'POST' && req.url === '/gate') return serveGate(req, res);
        if (req.method !== 'POST' || req.url !== '/code-perm') {
          res.writeHead(404, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ error: 'not found' }));
        }
        const tok = String(req.headers['x-code-perm-token'] || '');
        const matched = findPermEntry(tok);
        if (!matched) {
          res.writeHead(403, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ error: 'forbidden' }));
        }
        const chunks = [];
        const limit = 512 * 1024;
        let bytes = 0;
        req.on('data', (c) => {
          if (bytes > limit) return;
          bytes += c.length;
          if (bytes <= limit) return chunks.push(c);
          chunks.length = 0;
          res.writeHead(413, { 'content-type': 'application/json', connection: 'close' });
          res.end(JSON.stringify({ behavior: 'deny', message: '权限请求过大' }));
        });
        req.on('end', async () => {
          if (bytes > limit || res.destroyed) return;
          let payload;
          try { payload = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
          catch {
            res.writeHead(400, { 'content-type': 'application/json' });
            return res.end(JSON.stringify({ behavior: 'deny', message: '请求格式错误' }));
          }
          try {
            const current = permHandlers.get(matched.token);
            if (!current) {
              if (!res.destroyed) {
                res.writeHead(403, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ behavior: 'deny', error: 'forbidden', message: '本轮已停止' }));
              }
              return;
            }
            if (payload && payload.sessionId !== undefined && payload.sessionId !== null &&
                String(payload.sessionId) !== '' && String(payload.sessionId) !== current.sessionId) {
              if (!res.destroyed) {
                res.writeHead(403, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ behavior: 'deny', error: 'forbidden', message: '会话不匹配' }));
              }
              return;
            }
            const safePayload = payload && typeof payload === 'object' && !Array.isArray(payload)
              ? { ...payload, sessionId: current.sessionId }
              : { sessionId: current.sessionId };
            const decision = await current.fn(safePayload);
            if (!res.destroyed) {
              res.writeHead(200, { 'content-type': 'application/json' });
              res.end(JSON.stringify(decision));
            }
          } catch (e) {
            if (!res.destroyed) {
              res.writeHead(200, { 'content-type': 'application/json' });
              res.end(JSON.stringify({ behavior: 'deny', message: e.message || '批准失败' }));
            }
          }
        });
      });
      // 只限收头、收体时间。收完请求后可以长时间等待人工审批。
      srv.requestTimeout = 30000;
      srv.headersTimeout = 15000;
      srv.once('error', reject);
      const ready = () => {
        srv.unref();
        permServer = srv;
        permUrl = permSocket ? 'http://unix/code-perm' : `http://127.0.0.1:${srv.address().port}/code-perm`;
        resolve(permUrl);
      };
      if (permSocket) srv.listen(permSocket, ready);
      else srv.listen(0, '127.0.0.1', ready);
    });
    try { return await permStarting; }
    finally { permStarting = null; }
  }

  function registerPermHandler(sessionId, fn) {
    const token = crypto.randomBytes(24).toString('hex');
    permHandlers.set(token, { sessionId: String(sessionId), fn });
    return token;
  }

  function unregisterPermHandler(key, fn) {
    const k = String(key || '');
    const direct = permHandlers.get(k);
    if (direct) {
      if (!fn || direct.fn === fn) permHandlers.delete(k);
      return;
    }
    for (const [tok, entry] of [...permHandlers.entries()]) {
      if (entry.sessionId === k && (!fn || entry.fn === fn)) permHandlers.delete(tok);
    }
  }

  // 写闸门（存底不卡对话 B2）：Claude 的 PreToolUse 钩子长等待到这里，闸门开了（或跳过 / 失败）回 {go:true}。
  // 令牌和批准用的分开：钩子令牌只能「等」，拿到了也批不了任何操作。
  function serveGate(req, res) {
    const reply = (code, body) => { if (!res.destroyed) { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); } };
    const matched = findPermEntry(String(req.headers['x-code-gate-token'] || ''), gateHandlers);
    if (!matched) { req.resume(); return reply(403, { go: false, reason: '令牌不对或本轮已结束' }); }
    const chunks = [];
    let bytes = 0;
    req.on('data', (c) => { bytes += c.length; if (bytes <= 16 * 1024) chunks.push(c); });
    req.on('end', async () => {
      if (bytes > 16 * 1024) return reply(413, { go: false, reason: '请求过大' });
      let payload = {};
      try { payload = JSON.parse(Buffer.concat(chunks).toString('utf8')) || {}; } catch { return reply(400, { go: false, reason: '请求格式错误' }); }
      const current = gateHandlers.get(matched.token);
      if (!current) return reply(403, { go: false, reason: '本轮已结束' });
      try {
        const file = typeof payload.path === 'string' && payload.path.length <= 4096 ? payload.path : '';
        const r = await current.fn({ toolName: String(payload.tool_name || '').slice(0, 200), toolUseId: String(payload.tool_use_id || '').slice(0, 200), ...(file && { path: file }) });
        reply(200, r?.go ? { go: true } : { go: false, reason: r?.reason || '本轮已停止' });
      } catch (e) { reply(200, { go: false, reason: e?.message || '闸门出错' }); }
    });
  }

  function registerGateHandler(sessionId, fn) {
    const token = crypto.randomBytes(24).toString('hex');
    gateHandlers.set(token, { sessionId: String(sessionId), fn });
    return token;
  }

  // 这个执行者 + 权限档能不能「先开聊、写之前再等存底」（不能的退回先存底再开跑，已定第 3 条）
  function gateSupport(executor, permMode) {
    const d = DRIVERS[executor];
    if (!d) return { ok: false, why: '不支持的执行者' };
    if (permMode === 'plan') return { ok: true }; // 计划档只读
    if (d.protocol === 'claude-stream') {
      if (permSocket) return { ok: false, why: '沙箱模式还没接钩子' };
      const probed = probeExecutorCli(executor, resolveBin(executor)) || {};
      return probed.supportsSettings ? { ok: true } : { ok: false, why: '这个 Claude 版本不认 --settings，装不了钩子' };
    }
    // Codex「自动」档改工作区不发批准请求；反重力没有能拦的「自动」档：都先存底再开跑
    if (permMode === 'auto') return { ok: false, why: '「自动」档拦不住改文件' };
    return { ok: true };
  }

  // ---------------------------------------------------------------- 执行者二进制与四档权限探测
  function winClaudeCandidates() {
    const homeDir = HOME || os.homedir();
    const apps = path.join(localAppData || path.join(homeDir, 'AppData', 'Local'), 'Programs');
    return [
      ...(process.env.PATH || '').split(path.delimiter).filter(path.isAbsolute).map((x) => path.join(x, 'claude.exe')),
      path.join(homeDir, '.local', 'bin', 'claude.exe'),
      path.join(apps, 'claude-code', 'claude.exe'),
      path.join(apps, 'claude-code', 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'),
    ];
  }

  function winAgyCandidates() {
    const homeDir = HOME || os.homedir();
    const apps = path.join(localAppData || path.join(homeDir, 'AppData', 'Local'), 'Programs');
    return [
      ...(process.env.PATH || '').split(path.delimiter).filter(path.isAbsolute).map((x) => path.join(x, 'agy.exe')),
      path.join(homeDir, '.local', 'bin', 'agy.exe'),
      path.join(apps, 'antigravity', 'agy.exe'),
    ];
  }

  function isWinBatch(file) {
    return WIN && /\.(cmd|bat)$/i.test(String(file || ''));
  }

  function currentBins() {
    return typeof getBins === 'function' ? (getBins() || {}) : bins;
  }

  function resolveBinInfo(executor) {
    const driver = DRIVERS[executor];
    if (!driver) return { bin: '', reason: '不支持的执行者：' + executor };
    const noBatch = driver.protocol === 'claude-stream' || driver.protocol === 'acp';
    let sawBatch = false;
    const accept = (f) => {
      if (!f) return '';
      if (noBatch && isWinBatch(f)) { sawBatch = true; return ''; }
      return fs.statSync(f, { throwIfNoEntry: false })?.isFile() ? f : '';
    };
    const binMap = currentBins();
    if (Object.hasOwn(binMap, executor)) {
      const b = binMap[executor] || '';
      if (!b) return { bin: '', reason: `本机未找到 ${driver.name} CLI，请先安装并登录` };
      if (isExecSpec(b)) {
        if (noBatch && isWinBatch(b.cmd)) {
          return { bin: '', reason: `Windows 上不能直接通过 .cmd/.bat 启动 ${driver.name}，请配置原生可执行程序（.exe）` };
        }
        return { bin: { cmd: b.cmd, args: Array.isArray(b.args) ? b.args.map(String) : [] }, reason: '' };
      }
      if (noBatch && isWinBatch(b)) {
        return { bin: '', reason: `Windows 上不能直接通过 .cmd/.bat 启动 ${driver.name}，请配置原生可执行程序（.exe）` };
      }
      return { bin: b, reason: '' };
    }
    try {
      const found = resolveAccountExe(executor, HOME, CONF_DIR);
      const ok = accept(found);
      if (ok) return { bin: ok, reason: '' };
    } catch { /* 继续按默认位置查找 */ }
    if (driver.protocol === 'claude-stream') {
      const list = WIN ? winClaudeCandidates() : [path.join(HOME, '.local/bin/claude'), '/usr/local/bin/claude'];
      const hit = list.find((f) => accept(f));
      if (hit) return { bin: hit, reason: '' };
    } else if (driver.protocol === 'acp' && WIN) {
      const hit = winAgyCandidates().find((f) => accept(f));
      if (hit) return { bin: hit, reason: '' };
    }
    return {
      bin: '',
      reason: sawBatch
        ? `Windows 上只找到 ${executor}.cmd/.bat 包装脚本，未找到可直接运行的 ${driver.name} 原生程序（.exe）`
        : `本机未找到 ${driver.name} CLI，请先安装并登录`,
    };
  }

  function resolveBin(executor) {
    return resolveBinInfo(executor).bin;
  }

  function directCommand(bin, args) {
    if (isExecSpec(bin)) return [bin.cmd, [...(Array.isArray(bin.args) ? bin.args.map(String) : []), ...args]];
    if (typeof bin === 'string' && /\.[cm]?js$/i.test(bin)) return [process.execPath, [bin, ...args]];
    return [bin, args];
  }

  function acpCommandOf(bin) {
    if (isExecSpec(bin)) return bin;
    if (typeof bin === 'string' && /\.[cm]?js$/i.test(bin)) return { cmd: process.execPath, args: [bin] };
    return bin;
  }

  function buildExecutorEnv(executor, slot, extra = {}) {
    const source = typeof baseEnv === 'function' ? baseEnv(executor, slot) : process.env;
    const env = { ...source, NO_COLOR: '1', ...extra };
    for (const k of Object.keys(env)) {
      if (/^VPSC_/i.test(k) && !Object.hasOwn(extra, k)) delete env[k];
    }
    const caps = capsOf(executor);
    const homeEnv = caps.accounts.homeEnv;
    if (homeEnv === 'CLAUDE_CONFIG_DIR') {
      delete env.CLAUDE_CONFIG_DIR;
      dropClaudeSession(env);
      if (slot && slot !== 'default') env.CLAUDE_CONFIG_DIR = path.join(HOME, '.claude-' + slot);
    } else if (homeEnv === 'CODEX_HOME') {
      delete env.CODEX_HOME;
      if (slot && slot !== 'default') env.CODEX_HOME = path.join(HOME, '.codex-' + slot);
    } else if (homeEnv === 'profile-dir') {
      agyEnv(env, accountHome(HOME, executor, slot || 'default'), { windows: WIN });
    }
    // 非默认号一定是订阅登录：全局 key 不许抢先；没配 key 的中转地址一律不带
    dropGatewayEnv(env, Boolean(slot && slot !== 'default'));
    return env;
  }

  function probeExecutorCli(executor, bin, step) {
    const driver = DRIVERS[executor];
    if (!driver) return null;
    if (cliCaps && Object.hasOwn(cliCaps, executor)) {
      return cliCaps[executor];
    }
    if (!bin) return null;
    const key = binKeyOf(bin);
    if (probeCache.has(key)) return probeCache.get(key);
    let info = {};
    try {
      step?.('查程序帮助');
      const [exe, argv] = driver.protocol === 'codex-app-server'
        ? (isExecSpec(bin) ? directCommand(bin, ['app-server', '--help']) : platform.accountCommand(bin, ['app-server', '--help']))
        : directCommand(bin, ['--help']);
      const out = execFileSync(exe, argv, { encoding: 'utf8', timeout: 5000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      if (driver.protocol === 'claude-stream') {
        const permSection = /--permission-mode[^\n]*(?:\n[^\n-][^\n]*)*/i.exec(out)?.[0] || '';
        const hasPermMode = /--permission-mode/i.test(out);
        const supportsAuto = hasPermMode ? /\bauto\b/i.test(permSection) : true;
        const supportsPromptTool = /--permission-prompt-tool/i.test(out);
        const supportsSettings = /--settings\b/i.test(out); // 写闸门的 PreToolUse 钩子靠它带进去
        let version = /\b(\d+\.\d+\.\d+(?:[-+][\w.]+)?)\b/.exec(out)?.[1] || '';
        if (!version) {
          try {
            const [vExe, vArgv] = directCommand(bin, ['--version']);
            const vOut = execFileSync(vExe, vArgv, { encoding: 'utf8', timeout: 3000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
            version = /\b(\d+\.\d+\.\d+(?:[-+][\w.]+)?)\b/.exec(vOut)?.[1] || '';
          } catch { /* --version 不可用时忽略 */ }
        }
        info = { supportsAuto, supportsPromptTool, supportsSettings, ...(version && { version }), probed: true };
      } else if (driver.protocol === 'codex-app-server') {
        info = { appServer: true, probed: true };
      } else if (driver.protocol === 'acp') {
        const parsed = parseAgyHelpModes(out);
        let version = /\b(\d+\.\d+\.\d+(?:[-+][\w.]+)?)\b/.exec(out)?.[1] || '';
        if (!version) {
          try {
            step?.('查程序版本');
            const [vExe, vArgv] = directCommand(bin, ['--version']);
            const vOut = execFileSync(vExe, vArgv, { encoding: 'utf8', timeout: 3000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
            version = /\b(\d+\.\d+\.\d+(?:[-+][\w.]+)?)\b/.exec(vOut)?.[1] || '';
          } catch { /* --version 不可用时忽略 */ }
        }
        info = {
          helpModeFound: parsed.found,
          supportsAuto: parsed.supportsAuto,
          supportsTurbo: parsed.supportsTurbo,
          ...(parsed.modes.length && { helpModes: parsed.modes }),
          ...(version && { version }),
          probed: true,
        };
      }
    } catch (e) {
      if (driver.protocol === 'codex-app-server') {
        const stderr = String(e?.stderr || '');
        if (/unrecognized|unknown|invalid/i.test(stderr)) {
          info = { appServer: false, probed: true };
        }
      }
    }
    probeCache.set(key, info);
    return info;
  }

  async function probeAcpAvailableModes(executor, bin, step) {
    const driver = DRIVERS[executor];
    if (!driver || driver.protocol !== 'acp' || !bin) return null;
    if (cliCaps && Object.hasOwn(cliCaps, executor)) return cliCaps[executor];
    const base = probeExecutorCli(executor, bin, step) || {};
    if (base.helpModeFound || Array.isArray(base.availableModes) || base.acpProbed) return base;
    const key = binKeyOf(bin);
    if (acpProbeInflight.has(key)) {
      step?.('等已有探测');
      return acpProbeInflight.get(key);
    }
    const stamp = binStamp(bin);
    const saved = diskProbeGet(executor, bin, stamp, base.version);
    const savedModes = Array.isArray(saved?.availableModes) ? saved.availableModes.map(String).filter(Boolean) : [];
    if (savedModes.length) {
      const next = {
        ...base,
        ...(saved.version && { version: String(saved.version) }),
        availableModes: savedModes,
        supportsAuto: savedModes.includes('auto'),
        supportsTurbo: savedModes.includes('turbo'),
        acpProbed: true,
        probed: true,
      };
      probeCache.set(key, next);
      refreshInBackground(executor, bin, () => runAcpProbe(executor, bin, base, stamp, null, true));
      return next;
    }
    return runAcpProbe(executor, bin, base, stamp, step, false);
  }

  // background：盘上结果已先用上，这次只为刷新；失败或没拿到模式就保留盘上的，不降级
  function runAcpProbe(executor, bin, base, stamp, step, background) {
    const key = binKeyOf(bin);
    const task = (async () => {
      let client = null;
      try {
        step?.('初始化探测');
        const env = buildExecutorEnv(executor, 'default');
        client = openAcp({
          command: acpCommandOf(bin),
          args: capsOf(executor).acp.command,
          cwd: dirExists(HOME) ? HOME : os.tmpdir(),
          env,
          spawn,
          grace: 50,
          // 12-15 实测反重力 1.5.31 新建会话要 5.8–8.7 秒，原先 4 秒每次都超时：白等还拿不到模式、也落不了盘
          timeout: 20000,
          redact,
        });
        const initRes = await client.initialize();
        step?.('新建探测会话');
        const sess = await client.newSession({ cwd: dirExists(HOME) ? HOME : os.tmpdir(), mcpServers: [] });
        const avail = Array.isArray(sess?.modes?.availableModes) ? sess.modes.availableModes.map((m) => String(m.id || '')).filter(Boolean) : [];
        const agentVersion = initRes?.agentInfo?.version ? String(initRes.agentInfo.version) : (base.version || '');
        const next = {
          ...base,
          ...(agentVersion && { version: agentVersion }),
          ...(avail.length && { availableModes: avail }),
          supportsAuto: avail.includes('auto'),
          supportsTurbo: avail.includes('turbo'),
          acpProbed: true,
          probed: true,
        };
        if (background && !avail.length) return probeCache.get(key) || next;
        probeCache.set(key, next);
        if (avail.length) diskProbePut(executor, bin, stamp, base.version, { ...(agentVersion && { version: agentVersion }), availableModes: avail });
        return next;
      } catch {
        if (background) return probeCache.get(key) || base;
        const next = { ...base, supportsAuto: false, supportsTurbo: false, acpProbed: true, probed: true };
        probeCache.set(key, next);
        return next;
      } finally {
        step?.('关闭探测会话');
        if (client) await client.close().catch(() => { /* ACP 探测连接关闭 */ });
        acpProbeInflight.delete(key);
      }
    })();
    acpProbeInflight.set(key, task);
    return task;
  }

  function getCachedClaudeToolsProbe(executor, bin) {
    if (!bin) return null;
    if (cliCaps && Object.hasOwn(cliCaps, executor)) {
      const cap = cliCaps[executor];
      if (Array.isArray(cap?.defaultTools)) {
        const defaults = cap.defaultTools.map(String).filter((t) => t && !t.startsWith('mcp__'));
        return { ok: defaults.length > 0, defaultTools: defaults, tools: [...new Set([...defaults, ...CLAUDE_TASK_TOOLS])], reason: defaults.length ? null : '未返回默认内置工具列表' };
      }
      if (cap?.defaultTools === false || cap?.defaultToolsError) {
        return { ok: false, defaultTools: null, tools: null, reason: String(cap.defaultToolsError || '探测 Claude 默认内置工具失败，已退回默认工具集') };
      }
      return { ok: false, defaultTools: null, tools: null, reason: null, skipped: true };
    }
    const probed = probeExecutorCli(executor, bin) || {};
    const cacheKey = `${binKeyOf(bin)}@${probed.version || 'unknown'}`;
    const hit = defaultToolsCache.get(cacheKey);
    if (hit && !hit.ok && Date.now() - (hit.at || 0) > 600e3) { defaultToolsCache.delete(cacheKey); return null; }
    return hit || null;
  }

  // §6c：还没起过会话时空跑探一次命令清单：在目标目录起 claude -p，收到 system/init 立刻结束进程
  function probeClaudeCommands(executor, bin, cwd) {
    return new Promise((resolve) => {
      const driver = DRIVERS[executor];
      if (!driver || driver.protocol !== 'claude-stream' || !bin) return resolve(null);
      let p;
      try {
        const [exe, argv] = directCommand(bin, ['-p', 'hi', '--output-format', 'stream-json', '--verbose', '--no-session-persistence', '--strict-mcp-config', '--setting-sources', 'user']);
        p = spawn(exe, argv, { cwd: dirExists(cwd) ? cwd : (dirExists(HOME) ? HOME : os.tmpdir()), env: buildExecutorEnv(executor, 'default'), shell: false, stdio: ['pipe', 'pipe', 'pipe'], detached: platform.processGroup, windowsHide: true });
      } catch { return resolve(null); }
      activeProbeProcs.add(p);
      p.stdin?.on('error', () => { /* 可能立即退出 */ });
      p.stdin?.end();
      let settled = false;
      const done = (res) => { if (settled) return; settled = true; clearTimeout(timer); activeProbeProcs.delete(p); killProc(p); resolve(res); };
      const timer = setTimeout(() => done(null), 10000);
      timer.unref?.();
      const flush = readCliLines(p.stdout, line => {
        if (settled) return;
        let e; try { e = JSON.parse(line); } catch { return; }
        if (e && e.type === 'system' && e.subtype === 'init') done(claudeCommandList(e));
      }, () => done(null));
      p.on('error', () => done(null));
      p.on('close', () => { flush(); done(null); });
    });
  }

  async function probeClaudeDefaultTools(executor, bin) {
    const driver = DRIVERS[executor];
    if (!driver || driver.protocol !== 'claude-stream' || !bin) return null;
    const hit = getCachedClaudeToolsProbe(executor, bin);
    if (hit) return hit;
    const probed = probeExecutorCli(executor, bin) || {};
    const cacheKey = `${binKeyOf(bin)}@${probed.version || 'unknown'}`;
    if (defaultToolsInflight.has(cacheKey)) return defaultToolsInflight.get(cacheKey);
    const stamp = binStamp(bin);
    const saved = diskProbeGet(executor, bin, stamp, probed.version);
    const savedTools = Array.isArray(saved?.defaultTools) ? saved.defaultTools.map(String).filter((t) => t && !t.startsWith('mcp__')) : [];
    if (savedTools.length) {
      const res = { ok: true, defaultTools: savedTools, tools: [...new Set([...savedTools, ...CLAUDE_TASK_TOOLS])], version: probed.version || '', reason: null };
      defaultToolsCache.set(cacheKey, { ...res, at: Date.now() });
      refreshInBackground(executor, bin, () => runClaudeToolsProbe(executor, bin, probed, cacheKey, stamp, true));
      return res;
    }
    return runClaudeToolsProbe(executor, bin, probed, cacheKey, stamp, false);
  }

  // background：盘上结果已先用上，这次只为刷新；失败不覆盖内存里的好结果，也不写盘
  function runClaudeToolsProbe(executor, bin, probed, cacheKey, stamp, background) {
    const settle = (res) => {
      if (res.ok) {
        defaultToolsCache.set(cacheKey, { ...res, at: Date.now() });
        diskProbePut(executor, bin, stamp, probed.version, { defaultTools: res.defaultTools });
      } else if (!background) defaultToolsCache.set(cacheKey, { ...res, at: Date.now() });
      defaultToolsInflight.delete(cacheKey);
    };
    const task = new Promise((resolve) => {
      const env = buildExecutorEnv(executor, 'default');
      const [exe, argv] = directCommand(bin, [
        '-p', 'hi',
        '--tools', 'default',
        '--output-format', 'stream-json',
        '--verbose',
        '--no-session-persistence',
      ]);
      let p;
      try {
        p = spawn(exe, argv, {
          cwd: dirExists(HOME) ? HOME : os.tmpdir(),
          env,
          shell: false,
          stdio: ['pipe', 'pipe', 'pipe'],
          detached: platform.processGroup,
          windowsHide: true,
        });
      } catch {
        const res = { ok: false, defaultTools: null, tools: null, version: probed.version || '', reason: '启动 Claude 探测默认内置工具失败，已退回默认工具集' };
        settle(res);
        return resolve(res);
      }
      activeProbeProcs.add(p);
      if (p.stdin) {
        p.stdin.on('error', () => { /* 探测进程可能立即退出 */ });
        p.stdin.end();
      }
      let settled = false;
      const done = (res) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        activeProbeProcs.delete(p);
        settle(res);
        resolve(res);
      };
      const timer = setTimeout(() => {
        killProc(p);
        done({ ok: false, defaultTools: null, tools: null, version: probed.version || '', reason: '探测 Claude 默认内置工具超时，已退回默认工具集' });
      }, 8000);
      timer.unref?.();

      const onLine = (line) => {
        if (settled) return;
        let e;
        try { e = JSON.parse(line); } catch { return; }
        if (e && e.type === 'system' && e.subtype === 'init' && Array.isArray(e.tools)) {
          const defaultTools = e.tools.map(String).filter((t) => t && !t.startsWith('mcp__'));
          killProc(p);
          if (defaultTools.length > 0) {
            const tools = [...new Set([...defaultTools, ...CLAUDE_TASK_TOOLS])];
            done({ ok: true, defaultTools, tools, version: probed.version || '', reason: null });
          } else {
            done({ ok: false, defaultTools: null, tools: null, version: probed.version || '', reason: 'Claude system/init 未返回内置工具列表，已退回默认工具集' });
          }
        }
      };

      const flush = readCliLines(p.stdout, onLine, reason => {
        done({ ok: false, defaultTools: null, tools: null, version: probed.version || '', reason });
        killProc(p);
      });
      p.once('error', () => done({ ok: false, defaultTools: null, tools: null, version: probed.version || '', reason: '探测 Claude 默认内置工具失败，已退回默认工具集' }));
      p.once('close', () => {
        flush();
        done({ ok: false, defaultTools: null, tools: null, version: probed.version || '', reason: '探测 Claude 默认内置工具未收到 init 事件，已退回默认工具集' });
      });
    });
    defaultToolsInflight.set(cacheKey, task);
    return task;
  }

  async function ensurePermProbed(executor, step) {
    const driver = DRIVERS[executor];
    if (!driver) return;
    const { bin } = resolveBinInfo(executor);
    if (!bin) return;
    if (driver.protocol === 'acp') {
      await probeAcpAvailableModes(executor, bin, step);
    }
  }

  async function ensureAllProbed() {
    await Promise.all(Object.keys(DRIVERS).map(async (id) => {
      const driver = DRIVERS[id];
      const { bin } = resolveBinInfo(id);
      if (!bin) return;
      if (driver.protocol === 'acp') await probeAcpAvailableModes(id, bin);
      else if (driver.protocol === 'claude-stream') await probeClaudeDefaultTools(id, bin);
    }));
  }

  function permModesFor(executor) {
    const driver = DRIVERS[executor];
    if (!driver) throw fault(400, '不支持的执行者：' + executor);
    const bin = resolveBin(executor);
    const probed = probeExecutorCli(executor, bin) || {};
    if (driver.protocol === 'claude-stream') {
      const autoOk = probed.supportsAuto !== false;
      const askOk = probed.supportsPromptTool !== false;
      return {
        ask: askOk
          ? { supported: true, native: 'default', label: '问我', approvalVia: 'permission-prompt-tool' }
          : { supported: false, native: 'default', label: '问我', why: '当前 Claude Code 版本不支持 --permission-prompt-tool' },
        'auto-edit': askOk
          ? { supported: true, native: 'acceptEdits', label: '自动改文件', approvalVia: 'permission-prompt-tool' }
          : { supported: false, native: 'acceptEdits', label: '自动改文件', why: '当前 Claude Code 版本不支持 --permission-prompt-tool' },
        auto: autoOk
          ? { supported: true, native: 'auto', label: '自动', approvalVia: 'permission-prompt-tool' }
          : { supported: false, native: 'auto', label: '自动', why: '当前本机 Claude Code CLI 版本不支持 --permission-mode auto' },
        plan: { supported: true, native: 'plan', label: '计划' },
      };
    }
    if (driver.protocol === 'acp') {
      const avail = Array.isArray(probed.availableModes) ? probed.availableModes : null;
      const nativeAuto = avail
        ? (avail.includes('auto') ? 'auto' : avail.includes('turbo') ? 'turbo' : '')
        : (probed.supportsAuto === true ? 'auto' : probed.supportsTurbo === true ? 'turbo' : '');
      const autoOk = Boolean(nativeAuto);
      const verNote = probed.version ? `（当前版本 ${probed.version}）` : '';
      return {
        ask: { supported: true, native: 'default', label: '问我', approvalVia: 'acp' },
        'auto-edit': { supported: true, native: 'accept-edits', label: '自动改文件', approvalVia: 'acp' },
        auto: autoOk
          ? { supported: true, native: nativeAuto, label: '自动', approvalVia: 'acp' }
          : {
            supported: false,
            native: 'auto',
            label: '自动',
            why: `当前反重力 CLI${verNote}未探测到 auto / turbo 自动模式（仅检测到：${avail ? avail.join(' / ') : 'default / accept-edits / plan'}）`,
          },
        plan: { supported: true, native: 'plan', label: '计划' },
      };
    }
    const appServerOk = probed.appServer !== false;
    return {
      ask: appServerOk
        ? { supported: true, native: 'untrusted', sandbox: 'workspace-write', sandboxPolicyType: 'workspaceWrite', label: '问我', approvalVia: 'app-server' }
        : { supported: false, native: 'untrusted', label: '问我', why: '当前 Codex CLI 拿不到 app-server 批准请求，不支持「问我」档' },
      'auto-edit': appServerOk
        ? { supported: true, native: 'untrusted', sandbox: 'workspace-write', sandboxPolicyType: 'workspaceWrite', label: '自动改文件', approvalVia: 'app-server' }
        : { supported: false, native: 'untrusted', label: '自动改文件', why: '当前 Codex CLI 拿不到 app-server 批准请求，不支持「自动改文件」档' },
      auto: { supported: true, native: 'on-request', sandbox: 'workspace-write', sandboxPolicyType: 'workspaceWrite', label: '自动', approvalVia: appServerOk ? 'app-server' : 'none' },
      plan: { supported: true, native: 'untrusted', sandbox: 'read-only', sandboxPolicyType: 'readOnly', label: '计划' },
    };
  }

  function validatePermMode(executor, mode, customPermModes = null) {
    const m = String(mode || 'ask').trim();
    if (FORBIDDEN_PERM_MODES.has(m.toLowerCase())) {
      throw fault(400, '不提供「全部放开」权限档', { code: 'PERM_MODE_FORBIDDEN' });
    }
    if (!VALID_PERM_MODES.includes(m)) {
      throw fault(400, '权限档位无效，可选：ask / auto-edit / auto / plan');
    }
    const modes = customPermModes || permModesFor(executor);
    const cap = modes[m];
    if (!cap || !cap.supported) {
      throw fault(400, cap?.why || `${DRIVERS[executor]?.name || executor} 不支持权限档「${m}」`, {
        code: 'PERM_MODE_UNSUPPORTED',
        executor,
        permMode: m,
      });
    }
    return { mode: m, cap };
  }

  function validateEffort(e, executor) {
    const v = String(e || '').trim();
    if (!v) return '';
    const ok = EFFORTS[executor] || [];
    if (!ok.includes(v)) throw fault(400, `${DRIVERS[executor]?.name || executor}不支持思考强度「${v}」（可用：${ok.join(' / ') || '无'}）`);
    return v;
  }

  function validateModel(m) {
    const s = String(m || '').trim();
    if (s && !MODEL_RE.test(s)) throw fault(400, '模型名无效：' + s);
    return s;
  }

  function listCaps({ canTerminal = () => false } = {}) {
    return Object.values(DRIVERS).map((d) => {
      const { bin, reason } = resolveBinInfo(d.id);
      const toolsProbe = d.protocol === 'claude-stream' ? getCachedClaudeToolsProbe(d.id, bin) : null;
      return {
        id: d.id,
        name: d.name,
        protocol: d.protocol,
        available: Boolean(bin),
        ...(!bin && reason && { unavailableReason: reason }),
        terminal: Boolean(canTerminal(d)),
        permModes: permModesFor(d.id),
        ...(d.protocol === 'claude-stream' && toolsProbe && !toolsProbe.skipped && {
          nativeTodos: Boolean(toolsProbe.ok),
          ...(toolsProbe.ok ? { defaultToolsCount: toolsProbe.defaultTools.length } : { nativeTodosReason: toolsProbe.reason }),
        }),
      };
    });
  }

  // ---------------------------------------------------------------- 三家执行轮次
  async function runClaudeTurn(ctx) {
    const {
      sessionId, turnN, executor, cwd, refDirs = [], slot = 'default', pick = '', effort = '',
      permMode, permCap, promptText, run, initialTodos = [], allowFreshOnMissing = false, images = [],
      onPid, onSid, onModel, onInit, onActivity, onText, onSys, onStepStart, onStepEnd,
      onTodos, onContext, onCost, onAllowSession, hasAllowKey, requestApproval, requestQuestion,
      onContextLost,
    } = ctx;

    const { bin, reason } = resolveBinInfo(executor);
    if (!bin) throw fault(400, reason || '本机未找到 Claude Code，请先安装并登录');
    const turnImages = loadTurnImages(images);
    let cbUrl, toolsProbe;
    try {
      cbUrl = await waitStartup(ensurePermServer(), ctx.startupSignal);
      ctx.startupSignal?.throwIfAborted();
      toolsProbe = await waitStartup(probeClaudeDefaultTools(executor, bin), ctx.startupSignal);
    } catch (e) {
      if (!run.stopped) throw e;
    }
    if (run.stopped) return { ok: false, failed: false, cost: 0, tok: null, errText: '' };

    let execCwd = cwd;
    const permHandler = async ({ toolName, input }) => {
      if (run.stopped) return { behavior: 'deny', message: '本轮已停止' };
      if (permMode === 'plan' && CLAUDE_TASK_TOOL_SET.has(toolName)) {
        return { behavior: 'allow', updatedInput: input || {} };
      }
      if (permMode === 'plan' && MUTATING_CLAUDE_TOOLS.has(toolName)) {
        return { behavior: 'deny', message: '当前处于计划档（只读），禁止修改文件或执行命令' };
      }
      if (toolName === 'AskUserQuestion' && Array.isArray(input?.questions)) {
        const outcome = await requestQuestion(input.questions);
        if (outcome.cancelled) return { behavior: 'deny', message: '用户取消了回答' };
        return { behavior: 'allow', updatedInput: { ...input, answers: outcome.answers || {} } };
      }
      const files = extractFilePaths(input);
      const file = files[0] || '';
      if (permMode === 'auto-edit' && EDIT_CLAUDE_TOOLS.has(toolName)) {
        if (files.length > 0 && !autoEditMismatch(input, execCwd) && files.every((f) => isPathInsideCwd(f, cwd, execCwd))) {
          return { behavior: 'allow', updatedInput: input || {} };
        }
      }
      const allowKey = 'tool:' + toolName;
      if (hasAllowKey?.(allowKey)) {
        return { behavior: 'allow', updatedInput: input || {} };
      }
      const cls = classifyTool(toolName, input);
      const outcome = await requestApproval({
        tool: toolName,
        kind: cls.kind === 'run' ? 'execute' : cls.kind === 'create' || cls.kind === 'edit' ? 'edit' : cls.kind,
        // 手机要核对原路径，不能只看去掉工作目录前缀、截短过的展示文字。
        rawFile: file, execCwd,
        ...approvalFlags(input),
        unverified: approvalMismatch(input, execCwd, file, input?.command),
        title: toolName + (input?.command ? '：' + String(input.command).slice(0, 80) : file ? '：' + relToCwd(file, cwd) : ''),
        detail: input?.command || file || JSON.stringify(input || {}).slice(0, 200),
        command: input?.command || '',
        file: file ? relToCwd(file, cwd) : '',
      });
      if (outcome.decision === 'allow_session') {
        await onAllowSession?.(allowKey);
        return { behavior: 'allow', updatedInput: input || {} };
      }
      if (outcome.decision === 'allow') {
        return { behavior: 'allow', updatedInput: input || {} };
      }
      return { behavior: 'deny', message: outcome.reason || '用户拒绝了此操作' };
    };
    const permToken = registerPermHandler(sessionId, permHandler);
    let permCfgDir = '';
    let mcpConfigArg = '';

    // 写闸门（存底不卡对话 B2）：开跑时存底还没好，就用 --settings 带一个 PreToolUse 钩子。不管哪个权限档、子代理里的调用也算，
    // 每次要写之前先到 /gate 等存底完成；闸门已开的轮不加钩子，平时没有额外开销。
    const gate = ctx.gate || null;
    let hook = null;
    // 视频文件夹（watchPaths）闸门开了也挂钩子：改大文件之前先完整复制一份（J3）
    if ((gate?.pending || gate?.watchPaths) && permMode !== 'plan') {
      if (!permSocket && (probeExecutorCli(executor, bin) || {}).supportsSettings) {
        const calls = [];
        const token = registerGateHandler(sessionId, async ({ toolName, toolUseId, path: file }) => {
          if (run.stopped) return { go: false, reason: '本轮已停止' };
          calls.push({ toolName, toolUseId });
          return gate.wait({ tool: toolName, paths: file ? [file] : [] });
        });
        hook = { token, calls, expect: new Map(), settingsFile: '' };
      } else if (gate.pending) gate.hookMissed?.('', { beforeOpen: true, why: '装不了钩子' });
    }
    // 钩子没生效的判定：一个要等闸门的 tool_use 到它的 tool_result 出来，/gate 都没收到这次调用
    const checkHook = (block) => {
      const want = hook.expect.get(block.tool_use_id);
      hook.expect.delete(block.tool_use_id);
      let i = hook.calls.findIndex((c) => c.toolUseId && c.toolUseId === block.tool_use_id);
      if (i < 0) i = hook.calls.findIndex((c) => !c.toolUseId && c.toolName === want.name);
      if (i >= 0) { hook.calls.splice(i, 1); return; }
      // 出错的结果不下结论：参数校验没过、被钩子自己拦下（连不上回环）都不会真的写
      if (block.is_error) return;
      gate.hookMissed?.(want.name, { beforeOpen: want.pending });
    };

    const permBridgeConfig = {
      mcpServers: {
        vpsc_perm: {
          command: process.execPath,
          args: permSocket ? ['/run/vpsc-code-perm.js', '--box'] : [path.join(__dirname, 'code-perm-mcp.js')],
          ...(!permSocket && {
            env: {
              VPSC_CODE_PERM_URL: cbUrl,
              VPSC_CODE_PERM_TOKEN: permToken,
              VPSC_CODE_SESSION_ID: sessionId,
              VPSC_CODE_TURN_N: String(turnN),
            },
          }),
        },
      },
    };

    const runOnce = (resumeSid, allowFallback) => new Promise((resolve) => {
      const env = buildExecutorEnv(executor, slot, permSocket ? {
        VPSC_CODE_PERM_URL: cbUrl,
        VPSC_CODE_PERM_TOKEN: permToken,
        VPSC_CODE_SESSION_ID: sessionId,
        VPSC_CODE_TURN_N: String(turnN),
      } : {});
      const cliArgs = [
        '-p',
        '--output-format', 'stream-json',
        '--verbose',
        '--permission-mode', permCap.native,
        '--mcp-config', mcpConfigArg,
        '--permission-prompt-tool', 'mcp__vpsc_perm__approve',
      ];
      if (turnImages.length) cliArgs.push('--input-format', 'stream-json');
      if (hook?.settingsFile) cliArgs.push('--settings', hook.settingsFile);
      if (toolsProbe?.ok && Array.isArray(toolsProbe.tools) && toolsProbe.tools.length) {
        cliArgs.push('--tools', toolsProbe.tools.join(','));
      }
      if (pick) cliArgs.push('--model', pick);
      if (effort) cliArgs.push('--effort', effort);
      if (resumeSid) cliArgs.push('--resume', resumeSid);
      for (const refDir of refDirs) {
        cliArgs.push('--add-dir', refDir);
      }

      const [exe, argv] = directCommand(bin, cliArgs);
      const p = spawn(exe, argv, {
        cwd,
        env,
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: platform.processGroup,
        windowsHide: true,
      });
      run.proc = p;
      const stderrDecoder = new StringDecoder('utf8');
      let stderrText = '';
      let gotText = false;
      let stepCount = 0;
      let isErr = false;
      let errText = '';
      let cost = 0;
      let tok = null;
      let curModel = ctx.model || '';
      let todos = initialTodos.map((x) => ({ ...x }));
      const pendingTaskCreates = new Map();
      const pendingTaskUpdates = new Map();

      run.abortForSaveError = (err) => {
        isErr = true;
        errText = err?.message || '会话保存失败';
        killProc(p);
      };
      if (Number.isSafeInteger(p.pid) && p.pid > 0) {
        onPid?.(p.pid);
      }
      if (p.stdin) {
        p.stdin.on('error', () => { /* 子进程可能提前关闭 stdin */ });
        p.stdin.end(turnImages.length
          ? JSON.stringify({ type: 'user', message: { role: 'user', content: [
            { type: 'text', text: promptText },
            ...turnImages.map((im) => ({ type: 'image', source: { type: 'base64', media_type: im.mime, data: im.data } })),
          ] } }) + '\n'
          : promptText);
      }

      const onLine = (line) => {
        try {
          let e;
          try { e = JSON.parse(line); } catch { return; }
          if (!e || typeof e !== 'object') return;
          if (typeof e.session_id === 'string' && e.session_id) {
            onSid?.(e.session_id);
          }
          if (e.type === 'system' && e.subtype === 'init') {
            execCwd = e.cwd ? String(e.cwd) : cwd;
            if (e.model) {
              curModel = String(e.model);
              onModel?.(curModel);
            }
            const mcpServers = (Array.isArray(e.mcp_servers) ? e.mcp_servers : [])
              .filter((m) => m && m.name !== 'vpsc_perm')
              .map((m) => ({
                name: String(m.name || ''),
                status: String(m.status || 'connected'),
                ok: m.status === 'connected' || m.status === 'ready' || m.ok === true,
              }));
            const skills = (Array.isArray(e.skills) ? e.skills : Array.isArray(e.slash_commands) ? e.slash_commands : [])
              .map((x) => (typeof x === 'string' ? { name: x } : { name: String(x.name || ''), ...(x.description && { desc: String(x.description) }) }));
            onInit?.({
              tools: Array.isArray(e.tools) ? e.tools.map(String) : [],
              mcpServers,
              skills,
              ...claudeCommandList(e),
              cwd: execCwd,
              model: curModel,
              executor,
              at: now(),
            });
            return;
          }
          if (e.type === 'assistant' && e.message && Array.isArray(e.message.content)) {
            if (!e.parent_tool_use_id && e.message.usage) {
              const used = picker.ctxOf(e.message.usage);
              if (used > 0) {
                onContext?.({ ctx: used, ctxUpdatedAt: now() });
              }
            }
            let todosChanged = false;
            // 子代理（Agent / Task 工具）吐的事件带 parent_tool_use_id：步骤收到父步骤下，它的文字是写给主代理的，不进主对话
            const subagent = typeof e.parent_tool_use_id === 'string' && e.parent_tool_use_id !== '';
            for (const block of e.message.content) {
              if (block.type === 'thinking' && block.thinking) {
                onActivity?.('thinking', '思考中');
              } else if (block.type === 'text' && subagent) {
                continue;
              } else if (block.type === 'text' && block.text && block.text.trim()) {
                onText?.(block.text.trim(), curModel);
                gotText = true;
              } else if (block.type === 'tool_use') {
                stepCount++;
                if (hook && block.id && writeGate.needsGate(block.name, block.input)) {
                  hook.expect.set(block.id, { name: String(block.name || ''), pending: gate.pending });
                }
                onStepStart?.({
                  id: block.id,
                  toolName: block.name,
                  input: block.input || {},
                  title: block.name,
                  ...(subagent && { parent: e.parent_tool_use_id }),
                  status: 'running',
                });
                if (block.name === 'TaskCreate' && block.id) {
                  pendingTaskCreates.set(block.id, {
                    subject: redact(String(block.input?.subject || '')).slice(0, 300),
                    activeForm: redact(String(block.input?.activeForm || '')).slice(0, 300),
                  });
                } else if (block.name === 'TaskUpdate') {
                  const tid = String(block.input?.taskId ?? block.input?.id ?? '').trim();
                  if (tid) {
                    if (block.id) pendingTaskUpdates.set(block.id, todos.map((x) => ({ ...x })));
                    const nextStatus = typeof block.input?.status === 'string' ? block.input.status.trim() : '';
                    const idx = todos.findIndex((x) => String(x.id) === tid);
                    if (nextStatus === 'deleted') {
                      if (idx >= 0) {
                        todos.splice(idx, 1);
                        todosChanged = true;
                      }
                    } else if (idx >= 0) {
                      const item = todos[idx];
                      if (nextStatus) item.status = nextStatus;
                      if (typeof block.input?.subject === 'string' && block.input.subject) item.subject = redact(block.input.subject).slice(0, 300);
                      if (typeof block.input?.activeForm === 'string') item.activeForm = redact(block.input.activeForm).slice(0, 300);
                      todosChanged = true;
                    } else {
                      todos.push({
                        id: tid,
                        subject: redact(String(block.input?.subject || '')).slice(0, 300),
                        activeForm: redact(String(block.input?.activeForm || '')).slice(0, 300),
                        status: nextStatus || 'pending',
                      });
                      todosChanged = true;
                    }
                    if (todosChanged) onTodos?.(todos.map((x) => ({ ...x })));
                  }
                }
              }
            }
            return;
          }
          if (e.type === 'user' && e.message && Array.isArray(e.message.content)) {
            for (const block of e.message.content) {
              if (block.type === 'tool_result' && block.tool_use_id) {
                if (hook?.expect.has(block.tool_use_id)) checkHook(block);
                onStepEnd?.(block.tool_use_id, block.is_error ? 'error' : 'done', { output: toolOutputText(block.content) });
                if (pendingTaskCreates.has(block.tool_use_id)) {
                  const meta = pendingTaskCreates.get(block.tool_use_id);
                  pendingTaskCreates.delete(block.tool_use_id);
                  if (!block.is_error) {
                    const txt = extractToolResultText(block.content);
                    const idMatch = /#([a-zA-Z0-9_-]+)/.exec(txt);
                    const id = idMatch ? idMatch[1] : 'tmp-' + String(block.tool_use_id).slice(-8);
                    const colonIdx = txt.indexOf(':');
                    const fallbackSubj = colonIdx >= 0 ? txt.slice(colonIdx + 1).trim() : '';
                    const entry = {
                      id,
                      subject: meta.subject || redact(fallbackSubj).slice(0, 300),
                      activeForm: meta.activeForm || '',
                      status: 'pending',
                    };
                    const existIdx = todos.findIndex((x) => String(x.id) === id);
                    if (existIdx >= 0) todos[existIdx] = entry;
                    else todos.push(entry);
                    onTodos?.(todos.map((x) => ({ ...x })));
                  }
                } else if (pendingTaskUpdates.has(block.tool_use_id)) {
                  const prevTodos = pendingTaskUpdates.get(block.tool_use_id);
                  pendingTaskUpdates.delete(block.tool_use_id);
                  if (block.is_error) {
                    todos = prevTodos;
                    onTodos?.(todos.map((x) => ({ ...x })));
                  }
                }
              }
            }
            return;
          }
          if (e.type === 'result') {
            if (typeof e.session_id === 'string' && e.session_id) onSid?.(e.session_id);
            if (e.modelUsage && typeof e.modelUsage === 'object') {
              const first = Object.values(e.modelUsage).find((u) => u && Number(u.contextWindow) > 0);
              if (first) onContext?.({ ctxMax: Number(first.contextWindow) });
            }
            if (Number.isFinite(e.total_cost_usd)) {
              cost += Number(e.total_cost_usd);
              onCost?.(Number(e.total_cost_usd));
            }
            if (e.usage && usage?.addTokens) tok = usage.addTokens(tok, e);
            else if (e.usage) {
              tok = {
                in: Number(e.usage.input_tokens) || 0,
                out: Number(e.usage.output_tokens) || 0,
                cached: Number(e.usage.cache_read_input_tokens) || 0,
              };
            }
            if (e.usage) {
              const input = Number(e.usage.input_tokens) || 0;
              const cacheRead = Number(e.usage.cache_read_input_tokens) || 0;
              const cacheWrite = Number(e.usage.cache_creation_input_tokens) || 0;
              const output = Number(e.usage.output_tokens) || 0;
              if (input || cacheRead || cacheWrite || output) {
                onContext?.({ ctxByType: { input, cacheRead, ...(cacheWrite > 0 && { cacheWrite }), output, thinking: 0 } });
              }
            }
            if (e.is_error) {
              isErr = true;
              errText = String(e.result || (Array.isArray(e.errors) && e.errors.join('\n')) || '执行出错').slice(0, 500);
              if (!(allowFallback && !gotText && stepCount === 0 && isSessionMissingError(errText))) {
                onSys?.(errText, { err: true });
              }
            } else if (!gotText && typeof e.result === 'string' && e.result.trim()) {
              onText?.(e.result.trim(), curModel);
              gotText = true;
            }
          }
        } catch (err) {
          isErr = true;
          errText = err?.message || '会话处理失败';
          onSys?.(errText, { err: true });
          killProc(p);
        }
      };

      const flush = readCliLines(p.stdout, onLine, reason => {
        isErr = true;
        errText = reason;
        killProc(p);
        onSys?.(reason, { err: true });
      });
      p.stderr.on('data', d => { stderrText = (stderrText + stderrDecoder.write(d)).slice(-4000); });
      let finished = false;
      const done = (code) => {
        if (finished) return;
        finished = true;
        flush();
        stderrText += stderrDecoder.end();
        const failed = !run.stopped && (isErr || (Boolean(code) && !gotText));
        const combinedErr = errText || stderrText;
        if (failed && allowFallback && !gotText && stepCount === 0 && isSessionMissingError(combinedErr)) {
          return resolve({ ok: false, failed: true, sessionMissing: true, cost, tok, errText: combinedErr });
        }
        if (failed && !errText) {
          const msg = `Claude 出错（退出码 ${code}）：${stderrText.trim().split('\n').slice(-4).join(' ') || '没有输出'}`;
          onSys?.(msg, { err: true });
        }
        resolve({ ok: !failed && !run.stopped, failed, cost, tok, errText: combinedErr });
      };
      p.once('error', (e) => { stderrText += e.message; done(127); });
      p.once('close', (code) => done(code));
    });

    try {
      if (permSocket) mcpConfigArg = JSON.stringify(permBridgeConfig);
      else {
        // 本轮令牌只交给 vpsc_perm：配置写进本轮私有临时文件，命令行只带路径，令牌不进执行器环境变量也不进命令行。
        try {
          permCfgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-perm-'));
          const cfgFile = path.join(permCfgDir, 'mcp.json');
          fs.writeFileSync(cfgFile, JSON.stringify(permBridgeConfig), { flag: 'wx', mode: 0o600 }); // guard:ok 本轮私有临时目录里的一次性 MCP 配置，轮末删除
          mcpConfigArg = cfgFile;
          if (hook) {
            // 钩子令牌只能等闸门；地址和令牌放本轮私有文件，命令行只带路径
            const gateCfg = path.join(permCfgDir, 'gate.json');
            fs.writeFileSync(gateCfg, JSON.stringify({ url: cbUrl.replace(/\/code-perm$/, '/gate'), token: hook.token }), { flag: 'wx', mode: 0o600 }); // guard:ok 本轮私有临时目录里的一次性钩子配置，轮末删除
            hook.settingsFile = path.join(permCfgDir, 'settings.json');
            fs.writeFileSync(hook.settingsFile, JSON.stringify(writeGate.hookSettings({ cfgFile: gateCfg })), { flag: 'wx', mode: 0o600 }); // guard:ok 同上
          }
        } catch {
          const msg = '无法准备本轮批准桥（临时目录不可写）';
          onSys?.(msg, { err: true });
          return { ok: false, failed: true, cost: 0, tok: null, errText: msg };
        }
      }
      const canFallback = Boolean(allowFreshOnMissing && ctx.sid);
      const res = await runOnce(ctx.sid || '', canFallback);
      if (res.sessionMissing && !run.stopped) {
        onContextLost?.();
        const fresh = await runOnce('', false);
        return { ...fresh, contextLost: true };
      }
      return res;
    } finally {
      unregisterPermHandler(permToken, permHandler);
      if (hook) gateHandlers.delete(hook.token);
      if (permCfgDir) try { fs.rmSync(permCfgDir, { recursive: true, force: true }); } catch { /* 临时目录清理失败不影响本轮结果 */ }
    }
  }

  function fetchClaudeContextBreakdown({
    sessionId, executor, cwd, slot = 'default', expectedSid, isStillValid = () => true, onResult,
  }) {
    const { bin } = resolveBinInfo(executor);
    if (!bin || !expectedSid || !dirExists(cwd) || closed) return Promise.resolve(null);
    cancelContextProbe(sessionId);
    const env = buildExecutorEnv(executor, slot);
    const cliArgs = [
      '-p',
      '--output-format', 'stream-json',
      '--verbose',
      '--no-session-persistence',
      '--resume', expectedSid,
    ];
    const [exe, argv] = directCommand(bin, cliArgs);
    return new Promise((resolve) => {
      let p;
      try {
        p = spawn(exe, argv, {
          cwd,
          env,
          shell: false,
          stdio: ['pipe', 'pipe', 'pipe'],
          detached: platform.processGroup,
          windowsHide: true,
        });
      } catch {
        const patch = {
          ctxBreakdown: null,
          ctxBreakdownSource: null,
          ctxBreakdownReason: '执行 Claude /context 获取分项失败',
        };
        Promise.resolve(onResult?.(patch)).catch(() => { /* 忽略回调异常 */ }).finally(() => resolve(patch));
        return;
      }
      const entry = { proc: p, timer: null, cancelled: false };
      ctxProcs.set(sessionId, entry);
      if (p.stdin) {
        p.stdin.on('error', () => { /* 子进程可能提前关闭 stdin */ });
        p.stdin.end('/context');
      }
      let tooLarge = false, textBytes = 0;
      let resultText = '';
      const assistantTexts = [];
      let settled = false;
      entry.timer = setTimeout(() => {
        if (settled) return;
        killProc(p);
        void finish(124);
      }, 10000);
      entry.timer.unref?.();

      const parseLine = (line) => {
        let e;
        try { e = JSON.parse(line); } catch { return; }
        if (!e || typeof e !== 'object') return;
        if (e.type === 'result' && !e.is_error && typeof e.result === 'string' && e.result.trim()) {
          resultText = e.result;
        } else if (e.type === 'assistant' && Array.isArray(e.message?.content)) {
          for (const b of e.message.content) {
            if (b?.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
              textBytes += Buffer.byteLength(b.text);
              if (textBytes > LINE_LIMIT) { tooLarge = true; killProc(p); return; }
              assistantTexts.push(b.text);
            }
          }
        }
      };

      const finish = async (code) => {
        if (settled) return;
        settled = true;
        if (entry.timer) clearTimeout(entry.timer);
        if (ctxProcs.get(sessionId) === entry) ctxProcs.delete(sessionId);
        if (entry.cancelled || closed || !isStillValid()) {
          return resolve(null);
        }
        flush();
        const text = resultText || assistantTexts.join('\n');
        const report = !tooLarge && code === 0 ? parseContextReport(text) : null;
        const patch = report?.breakdown
          ? {
            ctxBreakdown: report.breakdown,
            ctxBreakdownSource: 'cli-estimate',
            ctxBreakdownReason: null,
            ctxMcpTools: report.mcpTools,
            ...(report.used > 0 && { fallbackUsed: report.used }),
            ...(report.max > 0 && { fallbackMax: report.max }),
            ctxUpdatedAt: now(),
          }
          : {
            ctxBreakdown: null,
            ctxBreakdownSource: null,
            ctxMcpTools: null,
            ctxBreakdownReason: tooLarge ? 'Claude /context 输出过大，已停止读取' : code === 0
              ? '未能从 Claude /context 输出解析出上下文分项'
              : '执行 Claude /context 获取分项失败',
          };
        try {
          await onResult?.(patch);
        } catch { /* 后台补录分项异常不影响已完成轮次 */ }
        resolve(patch);
      };

      const flush = readCliLines(p.stdout, parseLine, () => {
        tooLarge = true;
        killProc(p);
        void finish(1);
      });
      p.once('error', () => { void finish(127); });
      p.once('close', (code) => { void finish(code ?? 1); });
    });
  }

  async function runAcpTurn(ctx) {
    const {
      executor, cwd, slot = 'default', pick = '', effort = '', permMode, permCap, promptText, images = [],
      run, allowFreshOnMissing = false, onPid, onSid, onModel, onInit, onActivity, onText,
      onSys, onStepStart, onStepEnd, onTodos, onContext, onAllowSession, hasAllowKey,
      requestApproval, onContextLost,
    } = ctx;
    if (run.stopped) return { ok: false, failed: false, cost: 0, tok: null, errText: '' };
    const { bin, reason } = resolveBinInfo(executor);
    if (!bin) throw fault(400, reason || '本机未找到反重力 CLI，请先安装并登录');
    const env = buildExecutorEnv(executor, slot);
    let saveError = null;
    let client = null;
    let curModel = ctx.model || '';
    let curInit = ctx.init || null;
    let contextLost = false;
    const connectAbort = new AbortController();
    run.abortConnect = connectAbort;
    run.abortForSaveError = (err) => {
      saveError = err;
      connectAbort.abort();
      if (client) {
        if (run.sessionId) client.cancel(run.sessionId);
        client.close().catch(() => { /* 写盘失败终止进程 */ });
      }
    };
    let buffer = '';
    let tok = null;
    let failed = false;
    let errText = '';
    const flushText = () => {
      if (buffer.trim()) onText?.(buffer.trim(), curModel);
      buffer = '';
    };
    const openOpts = {
      command: acpCommandOf(bin),
      args: capsOf(executor).acp.command,
      cwd,
      env,
      spawn,
      permissionTimeout: 0,
      ...(acpTimeout !== undefined && { timeout: acpTimeout }),
      ...(acpMaxTimeout !== undefined && { maxTimeout: acpMaxTimeout }),
      redact,
      onUpdate(u) {
        try {
          if (u?.sessionUpdate === 'available_commands_update' && Array.isArray(u.availableCommands)) {
            curInit = {
              ...(curInit || { tools: [], mcpServers: [], cwd, model: curModel, executor, at: now() }),
              skills: u.availableCommands.map((c) => ({ name: String(c.name || ''), ...(c.description && { desc: String(c.description).slice(0, 120) }) })),
              commands: acpCommandList(u.availableCommands),
            };
            onInit?.(curInit);
          } else if (u?.sessionUpdate === 'plan' && Array.isArray(u.entries)) {
            const todos = u.entries.map((entry, idx) => ({
              id: String(entry?.id || (idx + 1)),
              subject: redact(String(entry?.content || entry?.subject || '')).slice(0, 300),
              activeForm: redact(String(entry?.activeForm || '')).slice(0, 300),
              status: String(entry?.status || 'pending'),
            }));
            onTodos?.(todos);
          }
        } catch (err) {
          saveError = err;
          client?.close().catch(() => { /* 写盘失败终止进程 */ });
        }
      },
    };
    const connectOnce = (resumeSid) => connectAcp(openOpts, {
      sessionParams: { cwd, mcpServers: [] },
      sessionId: resumeSid || '',
      mode: resumeSid ? 'resume' : 'new',
      retries: 1,
      retryDelay: acpRetryDelay,
      signal: connectAbort.signal,
      isStopped: () => run.stopped,
      onClient(cl) {
        client = cl;
        run.acpClient = cl;
        if (Number.isSafeInteger(cl.pid) && cl.pid > 0) {
          onPid?.(cl.pid);
        }
      },
    });
    try {
      let conn;
      let resumeSid = ctx.sid || '';
      try {
        conn = await connectOnce(resumeSid);
      } catch (e) {
        if (allowFreshOnMissing && resumeSid && !run.stopped && isSessionMissingError(e?.message)) {
          if (client) await client.close().catch(() => { /* 清理失败的续接连接 */ });
          client = null;
          resumeSid = '';
          contextLost = true;
          onContextLost?.();
          conn = await connectOnce('');
        } else {
          throw e;
        }
      }
      client = conn.client;
      run.acpClient = client;
      const initRes = conn.init;
      const agentVersion = initRes?.agentInfo?.version ? String(initRes.agentInfo.version) : '';
      if (run.stopped) return { ok: false, failed: false, cost: 0, tok: null, errText: '', ...(contextLost && { contextLost }) };
      const sess = conn.session;
      const sid = resumeSid || sess?.sessionId;
      if (typeof sid !== 'string' || !/^[\w-]{1,128}$/.test(sid)) throw fault(500, '反重力未返回有效会话号');
      onSid?.(sid);
      if (sess?.models?.currentModelId) {
        curModel = String(sess.models.currentModelId);
        onModel?.(curModel);
      }
      const availModes = Array.isArray(sess?.modes?.availableModes) ? sess.modes.availableModes.map((m) => m.id) : null;
      let targetMode = permCap.native;
      if (availModes) {
        const cacheKey = binKeyOf(bin);
        const prev = probeCache.get(cacheKey) || {};
        probeCache.set(cacheKey, {
          ...prev,
          ...(agentVersion && { version: agentVersion }),
          availableModes: availModes,
          supportsAuto: availModes.includes('auto'),
          supportsTurbo: availModes.includes('turbo'),
          acpProbed: true,
          probed: true,
        });
        // 真会话看到的模式也落盘：下次启动读能力清单不用再等探测
        if (availModes.length) diskProbePut(executor, bin, binStamp(bin), (probeExecutorCli(executor, bin) || {}).version, { ...(agentVersion && { version: agentVersion }), availableModes: availModes.map(String) });
        if (permMode === 'auto' && !availModes.includes(targetMode)) {
          if (availModes.includes('auto')) targetMode = 'auto';
          else if (availModes.includes('turbo')) targetMode = 'turbo';
        }
        if (!availModes.includes(targetMode)) {
          const verNote = agentVersion ? `（版本 ${agentVersion}）` : '';
          throw fault(400, `反重力${verNote}不支持权限模式「${targetMode}」（可用：${availModes.join(' / ')}）`);
        }
      }
      // 写闸门（B4 定案）：「自动改文件」开跑时存底还没好，反重力改跑 default（改文件也发批准请求），
      // 改文件的批准由回环代答：等存底完成、只放会话文件夹里的 edit；跑命令照原来的规矩出卡片。用户看到的跟原来一样
      if (permMode === 'auto-edit' && ctx.gate?.pending && (!availModes || availModes.includes('default'))) targetMode = 'default';
      if (sess?.modes?.currentModeId !== targetMode) {
        try {
          await client.setMode(sid, targetMode);
        } catch (err) {
          throw fault(400, `反重力切换权限模式「${targetMode}」失败：${err?.message || '未知错误'}`);
        }
      }
      if (pick && pick !== curModel && !run.stopped) {
        await client.setModel(sid, pick).then(() => { curModel = pick; onModel?.(curModel); }).catch(() => { /* 保留默认模型 */ });
      }
      if (effort && !run.stopped && typeof client.setConfigOption === 'function') {
        await client.setConfigOption(sid, 'thought_level', effort).catch((err) => {
          onSys?.(`反重力当前模型不支持思考强度「${effort}」，按模型默认强度跑（${redact(String(err?.message || '')).slice(0, 120)}）`);
        });
      }
      if (!curInit) {
        curInit = {
          tools: [],
          mcpServers: [],
          skills: [],
          cwd,
          model: curModel,
          executor,
          at: now(),
        };
      }
      onInit?.(curInit);
      run.sessionId = sid;

      const finalPrompt = permMode === 'plan'
        ? '【计划模式】请先只读调研并给出清晰的实现计划，不要修改任何文件或执行写命令。\n\n' + promptText
        : promptText;
      const turnImages = loadTurnImages(images);
      const result = await client.prompt(sid, finalPrompt, {
        ...(turnImages.length && { images: turnImages.map((im) => ({ mimeType: im.mime, data: im.data })) }),
        onUpdate(u) {
          try {
            if (!u || typeof u !== 'object') return;
            if (u.sessionUpdate === 'available_commands_update' && Array.isArray(u.availableCommands)) {
              curInit = {
                ...(curInit || { tools: [], mcpServers: [], cwd, model: curModel, executor, at: now() }),
                skills: u.availableCommands.map((c) => ({ name: String(c.name || ''), ...(c.description && { desc: String(c.description).slice(0, 120) }) })),
              commands: acpCommandList(u.availableCommands),
              };
              onInit?.(curInit);
            } else if (u.sessionUpdate === 'plan' && Array.isArray(u.entries)) {
              const todos = u.entries.map((entry, idx) => ({
                id: String(entry?.id || (idx + 1)),
                subject: redact(String(entry?.content || entry?.subject || '')).slice(0, 300),
                activeForm: redact(String(entry?.activeForm || '')).slice(0, 300),
                status: String(entry?.status || 'pending'),
              }));
              onTodos?.(todos);
            } else if (u.sessionUpdate === 'agent_thought_chunk') {
              onActivity?.('thinking', '思考中');
            } else if (u.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text' && typeof u.content.text === 'string') {
              buffer += u.content.text;
            } else if (u.sessionUpdate === 'usage_update') {
              const patch = {
                ctxBreakdown: null,
                ctxBreakdownSource: null,
                ctxBreakdownReason: NON_CLAUDE_BREAKDOWN_REASON,
                ctxUpdatedAt: now(),
              };
              if (Number.isSafeInteger(u.used)) patch.ctx = u.used;
              if (Number.isSafeInteger(u.size) && u.size > 0) patch.ctxMax = u.size;
              const input = Number(u.inputTokens ?? u.input_tokens) || 0;
              const cacheRead = Number(u.cachedReadTokens ?? u.cache_read_tokens ?? u.cached_read_tokens) || 0;
              const output = Number(u.outputTokens ?? u.output_tokens) || 0;
              const thinking = Number(u.thinkingTokens ?? u.thoughtTokens ?? u.thinking_tokens ?? u.thought_tokens) || 0;
              if (input || cacheRead || output || thinking) {
                patch.ctxByType = { input, cacheRead, output, thinking };
              }
              onContext?.(patch);
            } else if (u.sessionUpdate === 'tool_call') {
              flushText();
              const file = u.locations?.[0]?.path || extractFilePath(u.args || u.rawInput);
              onStepStart?.({
                id: u.toolCallId,
                toolName: u.name || u.kind || 'tool',
                input: { ...(u.args || u.rawInput || {}), ...(file && { path: file }) },
                title: u.title || u.name,
                status: 'running',
              });
            } else if (u.sessionUpdate === 'tool_call_update' && ['completed', 'failed'].includes(u.status)) {
              onStepEnd?.(u.toolCallId, u.status === 'failed' ? 'error' : 'done', { output: toolOutputText(u.content ?? u.rawOutput) });
            }
          } catch (err) {
            saveError = err;
            client.cancel(sid);
            client.close().catch(() => { /* 写盘失败终止进程 */ });
          }
        },
        async onPermission(call, options) {
          const once = options.find(o => o.kind === 'allow_once');
          // ACP 的长期允许会超出本次请求乃至当前会话。找不到唯一的单次选项就取消授权。
          const onceId = once?.optionId && options.filter(o => o.optionId === once.optionId).length === 1 ? once.optionId : null;
          const denyOpt = options.find((o) => o.kind === 'reject_once') || options.find((o) => o.kind?.startsWith('reject_'));
          const kind = String(call?.kind || 'other');
          if (permMode === 'plan' && ['edit', 'execute', 'delete', 'move'].includes(kind)) {
            return denyOpt?.optionId ?? null;
          }
          const locPaths = Array.isArray(call?.locations) && call.locations.length
            ? call.locations.map((loc) => (typeof loc?.path === 'string' ? loc.path.trim() : ''))
            : [];
          const rawPaths = [...extractFilePaths(call), ...extractFilePaths(call?.args), ...extractFilePaths(call?.rawInput)];
          const allEditPaths = [...locPaths, ...rawPaths];
          const editPaths = locPaths.length ? locPaths : rawPaths;
          const file = editPaths[0] || '';
          const execCwd = call?.rawInput?.Cwd || call?.rawInput?.cwd || call?.args?.Cwd || call?.args?.cwd || cwd;
          // 写闸门：放行之前先等存底完成（读、搜不等）；本轮停了就不放
          const gated = async (yes) => {
            if (!ctx.gate || !yes || !writeGate.acpNeedsGate(kind)) return yes;
            const g = await ctx.gate.wait({ tool: call?.name || kind, paths: kind === 'edit' || kind === 'delete' || kind === 'move' ? allEditPaths.map((p) => path.resolve(execCwd, p)) : [] });
            return g.go ? yes : (denyOpt?.optionId ?? null);
          };
          if (permMode === 'auto-edit' && kind === 'edit') {
            if (!(call?.locations != null && !Array.isArray(call.locations)) &&
                allEditPaths.length > 0 &&
                ![call, call?.args, call?.rawInput].some((x) => autoEditMismatch(x, cwd)) &&
                allEditPaths.every((p) => isPathInsideCwd(p, cwd, execCwd))) {
              return gated(onceId);
            }
          }
          const allowKey = 'acp:' + (call?.name || kind);
          if (hasAllowKey?.(allowKey)) {
            return gated(onceId);
          }
          flushText(); // 权限卡之前说的话不是拒绝后的回复
          const outcome = await requestApproval({
            tool: call?.name || kind,
            kind,
            rawFile: file,
            ...approvalFlags(call), ...approvalFlags(call?.args), ...approvalFlags(call?.rawInput),
            // 保留原手机会话授权范围。长期选项排在前面时依然只许手机点一次。
            phoneOnceOnly: options.find(o => o.kind === 'allow_once' || o.kind === 'allow_always')?.kind !== 'allow_once',
            unverified: !call?.name || editPaths.length > 1 || !onceId ||
              call?.locations != null && !Array.isArray(call.locations) ||
              call?.locations?.[0]?.path !== locPaths[0] ||
              [call, call?.args, call?.rawInput].some(input => approvalMismatch(input, cwd, file, call?.rawInput?.CommandLine)),
            title: call?.title || call?.name || kind,
            detail: call?.rawInput?.CommandLine || file || call?.title || '',
            command: call?.rawInput?.CommandLine || '',
            file: file ? relToCwd(file, cwd) : '',
          });
          if (outcome.decision === 'allow_session' || outcome.decision === 'allow') {
            if (outcome.decision === 'allow_session' && onceId) await onAllowSession?.(allowKey);
            return gated(onceId);
          }
          return denyOpt?.optionId ?? null;
        },
      });
      if (saveError) throw saveError;
      flushText();
      const ctxPatch = {
        ctxBreakdown: null,
        ctxBreakdownSource: null,
        ctxBreakdownReason: NON_CLAUDE_BREAKDOWN_REASON,
      };
      if (result?.usage) {
        const u = result.usage;
        const input = Number(u.inputTokens ?? u.input_tokens) || 0;
        const cacheRead = Number(u.cachedReadTokens ?? u.cache_read_tokens ?? u.cached_read_tokens) || 0;
        const output = Number(u.outputTokens ?? u.output_tokens) || 0;
        const thinking = Number(u.thinkingTokens ?? u.thoughtTokens ?? u.thinking_tokens ?? u.thought_tokens) || 0;
        tok = { in: input, out: output, cached: cacheRead, ...(thinking > 0 && { thinking }) };
        if (input || cacheRead || output || thinking) {
          ctxPatch.ctxByType = { input, cacheRead, output, thinking };
          ctxPatch.ctxUpdatedAt = now();
        }
      }
      onContext?.(ctxPatch);
      return { ok: !run.stopped, failed: false, cost: 0, tok, errText: '', ...(contextLost && { contextLost }) };
    } catch (e) {
      flushText();
      failed = !run.stopped;
      errText = (saveError || e)?.message || '反重力执行失败';
      if (failed) onSys?.(errText, { err: true });
      return { ok: false, failed, cost: 0, tok, errText, ...(contextLost && { contextLost }) };
    } finally {
      if (client) await client.close().catch(() => { /* 已关闭 */ });
    }
  }

  async function runCodexTurn(ctx) {
    const {
      executor, cwd, slot = 'default', pick = '', effort = '', permMode, permCap, promptText, images = [],
      run, allowFreshOnMissing = false, onPid, onSid, onModel, onInit, onActivity, onText,
      onSys, onStepStart, onStepEnd, onTodos, onContext, onAllowSession, hasAllowKey,
      requestApproval, requestQuestion, onContextLost,
    } = ctx;
    if (run.stopped) return { ok: false, failed: false, cost: 0, tok: null, errText: '' };
    const { bin, reason } = resolveBinInfo(executor);
    if (!bin) throw fault(400, reason || '本机未找到 Codex CLI，请先安装并登录');
    const env = buildExecutorEnv(executor, slot);
    const client = openCodex({ command: bin, args: ['app-server'], cwd, env, spawn, redact });
    run.codexClient = client;
    if (Number.isSafeInteger(client.pid) && client.pid > 0) {
      onPid?.(client.pid);
    }
    let tok = null;
    let textBuf = '';
    let curModel = ctx.model || '';
    let curInit = ctx.init || null;
    let failed = false;
    let errText = '';
    let contextLost = false;
    const flushBuf = () => {
      if (textBuf.trim()) {
        onText?.(textBuf.trim(), curModel);
      }
      textBuf = '';
    };

    try {
      let turnDoneResolve;
      let turnDoneReject;
      const turnDone = new Promise((res, rej) => { turnDoneResolve = res; turnDoneReject = rej; });
      turnDone.catch(() => { /* 由 await turnDone 统一处理 */ });
      run.abortForSaveError = (err) => {
        turnDoneReject(err);
        client.close().catch(() => { /* 写盘失败终止进程 */ });
      };

      const initRes = await client.initialize();
      if (run.stopped) return { ok: false, failed: false, cost: 0, tok: null, errText: '' };

      client.setHandlers({
        onExit(err) {
          turnDoneReject(err || Error('Codex app-server 进程退出'));
        },
        onNotification(method, params) {
          try {
            if (method === 'thread/started' && params?.thread?.id) {
              onSid?.(String(params.thread.id));
              if (params.thread.model) {
                curModel = String(params.thread.model);
                onModel?.(curModel);
              }
              curInit = {
                tools: Array.isArray(params.tools) ? params.tools.map(String) : ['shell', 'apply_patch', 'read_file'],
                mcpServers: (Array.isArray(params.mcpServers) ? params.mcpServers : []).map((m) => ({
                  name: String(m.name || ''), status: String(m.status || 'connected'), ok: m.status !== 'failed' && m.ok !== false,
                })),
                skills: (Array.isArray(params.skills) ? params.skills : []).map((x) => (typeof x === 'string' ? { name: x } : { name: String(x.name || '') })),
                cwd,
                model: curModel,
                executor,
                at: now(),
              };
              onInit?.(curInit);
            } else if (method === 'turn/plan/updated' && Array.isArray(params?.plan)) {
              const todos = params.plan.map((entry, idx) => {
                const rawSt = String(entry?.status || 'pending');
                return {
                  id: String(entry?.id || (idx + 1)),
                  subject: redact(String(entry?.step || entry?.subject || '')).slice(0, 300),
                  activeForm: '',
                  status: rawSt === 'inProgress' ? 'in_progress' : rawSt,
                };
              });
              onTodos?.(todos);
            } else if (method === 'item/reasoning/summaryTextDelta' || method === 'item/reasoning/delta') {
              onActivity?.('thinking', '思考中');
            } else if (method === 'item/agentMessage/delta' && typeof params?.delta === 'string') {
              textBuf += params.delta;
            } else if (method === 'item/started' && params?.item) {
              const it = params.item;
              if (it.type === 'reasoning') {
                onActivity?.('thinking', '思考中');
              } else if (['commandExecution', 'command_execution', 'fileChange', 'file_change', 'mcpToolCall', 'mcp_tool_call', 'readFile'].includes(it.type)) {
                flushBuf();
                const toolName = it.type === 'mcpToolCall' || it.type === 'mcp_tool_call'
                  ? 'mcp__' + (it.server || 'mcp') + '__' + (it.tool || 'call')
                  : it.type;
                onStepStart?.({
                  id: it.id,
                  toolName,
                  input: it.type === 'mcpToolCall' || it.type === 'mcp_tool_call'
                    ? (it.arguments && typeof it.arguments === 'object' ? it.arguments : {})
                    : { command: it.command, path: it.path || it.file },
                  title: it.command || it.path || it.tool || it.type,
                  status: 'running',
                });
              }
            } else if (method === 'item/completed' && params?.item) {
              const it = params.item;
              if ((it.type === 'agentMessage' || it.type === 'agent_message') && it.text) {
                textBuf = '';
                onText?.(String(it.text).trim(), curModel);
              } else if (it.id) {
                onStepEnd?.(it.id, it.status === 'failed' || it.status === 'declined' ? 'error' : 'done', {
                  output: toolOutputText(it.aggregatedOutput ?? it.aggregated_output ?? it.result ?? it.error),
                });
              }
            } else if (method === 'thread/tokenUsage/updated' && params?.tokenUsage) {
              const u = params.tokenUsage;
              const src = u.last || u.total || u;
              const input = Number(src.inputTokens ?? src.input_tokens) || 0;
              const cacheRead = Number(src.cachedInputTokens ?? src.cached_input_tokens) || 0;
              const cacheWrite = Number(src.cacheWriteInputTokens ?? src.cache_write_input_tokens) || 0;
              const output = Number(src.outputTokens ?? src.output_tokens) || 0;
              const thinking = Number(src.reasoningOutputTokens ?? src.reasoning_output_tokens) || 0;
              const used = Number(u.total?.inputTokens ?? u.last?.inputTokens ?? u.input_tokens ?? 0) + Number(u.total?.cachedInputTokens ?? u.last?.cachedInputTokens ?? 0);
              const patch = {
                ctxBreakdown: null,
                ctxBreakdownSource: null,
                ctxBreakdownReason: NON_CLAUDE_BREAKDOWN_REASON,
              };
              if (used > 0) { patch.ctx = used; patch.ctxUpdatedAt = now(); }
              if (Number(u.modelContextWindow) > 0) patch.ctxMax = Number(u.modelContextWindow);
              if (input || cacheRead || cacheWrite || output || thinking) {
                patch.ctxByType = { input, cacheRead, ...(cacheWrite > 0 && { cacheWrite }), output, thinking };
                patch.ctxUpdatedAt = now();
              }
              onContext?.(patch);
            } else if (method === 'turn/completed') {
              flushBuf();
              const patch = {
                ctxBreakdown: null,
                ctxBreakdownSource: null,
                ctxBreakdownReason: NON_CLAUDE_BREAKDOWN_REASON,
              };
              if (params?.usage) {
                const u = params.usage;
                const input = Number(u.input_tokens ?? u.inputTokens) || 0;
                const cacheRead = Number(u.cached_input_tokens ?? u.cachedInputTokens) || 0;
                const cacheWrite = Number(u.cache_write_input_tokens ?? u.cacheWriteInputTokens) || 0;
                const output = Number(u.output_tokens ?? u.outputTokens) || 0;
                const thinking = Number(u.reasoning_output_tokens ?? u.reasoningOutputTokens) || 0;
                tok = { in: input, out: output, cached: cacheRead, ...(thinking > 0 && { thinking }) };
                if (input > 0) { patch.ctx = input + cacheRead; patch.ctxUpdatedAt = now(); }
                if (input || cacheRead || cacheWrite || output || thinking) {
                  patch.ctxByType = { input, cacheRead, ...(cacheWrite > 0 && { cacheWrite }), output, thinking };
                }
              }
              onContext?.(patch);
              if (params?.turn?.status === 'failed' || params?.error) {
                const msg = params?.error?.message || params?.turn?.error?.message || 'Codex 执行失败';
                turnDoneReject(Error(msg));
              } else {
                turnDoneResolve(params);
              }
            } else if (method === 'error' || method === 'turn/failed') {
              turnDoneReject(Error(params?.error?.message || params?.message || 'Codex 执行失败'));
            }
          } catch (err) {
            turnDoneReject(err);
            client.close().catch(() => { /* 写盘失败终止进程 */ });
          }
        },
        async onApproval(method, params) {
          const isFile = /fileChange|applyPatch/i.test(method);
          const isCmd = /commandExecution|execCommand/i.test(method);
          if (permMode === 'plan') {
            return { decision: 'decline' };
          }
          const files = extractCodexApprovalFiles(params);
          const file = files[0] || '';
          const hasGrantRoot = Boolean(params?.grantRoot || params?.grant_root);
          const changes = params.changes || params.fileChanges;
          const changeEntries = [];
          for (const bucket of [params?.changes, params?.fileChanges]) {
            if (Array.isArray(bucket)) changeEntries.push(...bucket);
            else if (bucket && typeof bucket === 'object') changeEntries.push(...Object.values(bucket));
          }
          // 写闸门（B3）：决定放行之前先等存底完成；本轮停了就不放
          const gated = async (yes) => {
            if (!ctx.gate) return yes;
            const g = await ctx.gate.wait({ tool: isCmd ? 'commandExecution' : isFile ? 'fileChange' : method, paths: isFile ? files.map((f) => path.resolve(params?.cwd || cwd, f)) : [] });
            return g.go ? yes : { decision: 'decline' };
          };
          if (permMode === 'auto-edit' && isFile && !hasGrantRoot) {
            if (files.length > 0 &&
                !(params?.changes && typeof params.changes !== 'object') &&
                !(params?.fileChanges && typeof params.fileChanges !== 'object') &&
                ![params, ...changeEntries].some((input) => autoEditMismatch(input, cwd)) &&
                files.every((f) => isPathInsideCwd(f, cwd, params?.cwd || cwd))) {
              return gated({ decision: 'accept' });
            }
          }
          const allowKey = 'codex:' + (isCmd ? 'command' : isFile ? 'file' : method);
          if (!hasGrantRoot && hasAllowKey?.(allowKey)) {
            return gated({ decision: 'accept' });
          }
          // 变更可以是数组，也可以用文件名作键。两种表示都要核对键里的目标和附加要求。
          const change = changes && typeof changes === 'object' && Object.values(changes)[0];
          flushBuf(); // 有的请求没有先发 item/started，出卡前的文字也要先记下来
          const outcome = await requestApproval({
            tool: isCmd ? 'commandExecution' : isFile ? 'fileChange' : method,
            kind: isCmd ? 'execute' : isFile ? 'edit' : 'other',
            rawFile: file,
            ...approvalFlags(params), ...approvalFlags(change),
            unverified: files.length > 1 || Boolean(params.changes && params.fileChanges ||
              changes && typeof changes !== 'object') ||
              [params, change].some(input => approvalMismatch(input, cwd, file, params.command)),
            title: isCmd ? ('运行命令：' + String(params.command || params.parsedCmd || '').slice(0, 80)) : ('修改文件：' + (file ? relToCwd(file, cwd) : '未知路径')),
            detail: params.command || params.reason || (params.grantRoot ? 'grantRoot: ' + params.grantRoot : '') || files.join(', ') || '',
            command: params.command || '',
            file: file ? relToCwd(file, cwd) : '',
          });
          if (outcome.decision === 'allow_session') {
            await onAllowSession?.(allowKey);
            return gated({ decision: 'acceptForSession' });
          }
          if (outcome.decision === 'allow') return gated({ decision: 'accept' });
          return { decision: 'decline' };
        },
        async onQuestion(_method, params) {
          const outcome = await requestQuestion(params.questions || []);
          return { answers: outcome.cancelled ? {} : (outcome.answers || {}) };
        },
      });

      const threadParams = {
        cwd,
        approvalPolicy: permCap.native,
        sandbox: permCap.sandbox,
        ...(pick && { model: pick }),
      };
      let resumeSid = ctx.sid || '';
      let threadRes;
      if (resumeSid) {
        try {
          threadRes = await client.resumeThread({ ...threadParams, threadId: resumeSid });
        } catch (e) {
          if (allowFreshOnMissing && !run.stopped && isSessionMissingError(e?.message)) {
            resumeSid = '';
            contextLost = true;
            onContextLost?.();
            threadRes = await client.startThread(threadParams);
          } else {
            throw e;
          }
        }
      } else {
        threadRes = await client.startThread(threadParams);
      }
      const tid = resumeSid || threadRes?.thread?.id || threadRes?.threadId;
      if (typeof tid !== 'string' || !tid) throw fault(500, 'Codex 未返回有效线程号');
      onSid?.(tid);
      if (threadRes?.thread?.model || threadRes?.model) {
        curModel = String(threadRes.thread?.model || threadRes.model);
        onModel?.(curModel);
      }
      if (!curInit) {
        curInit = {
          tools: Array.isArray(initRes?.tools) ? initRes.tools.map(String) : ['shell', 'apply_patch'],
          mcpServers: (Array.isArray(threadRes?.mcpServers) ? threadRes.mcpServers : []).map((m) => ({
            name: String(m.name || ''), status: String(m.status || 'connected'), ok: m.ok !== false,
          })),
          skills: [],
          cwd,
          model: curModel,
          executor,
          at: now(),
        };
      }
      onInit?.(curInit);
      run.threadId = tid;

      const finalPrompt = permMode === 'plan'
        ? '【计划模式】请先只读分析并给出清晰的实现计划，不要修改任何文件。\n\n' + promptText
        : promptText;
      if (run.stopped) return { ok: false, failed: false, cost: 0, tok: null, errText: '', ...(contextLost && { contextLost }) };
      const startRes = await client.startTurn({
        threadId: tid,
        input: [{ type: 'text', text: finalPrompt }, ...(Array.isArray(images) ? images : []).map((im) => ({ type: 'localImage', path: im.path }))],
        ...(effort && { effort }),
        approvalPolicy: permCap.native,
        sandboxPolicy: { type: permCap.sandboxPolicyType || (permCap.sandbox === 'read-only' ? 'readOnly' : 'workspaceWrite') },
      });
      run.turnId = startRes?.turn?.id || startRes?.turnId || '';
      if (run.stopped) return { ok: false, failed: false, cost: 0, tok: null, errText: '', ...(contextLost && { contextLost }) };
      await turnDone;
      flushBuf();
      return { ok: !run.stopped, failed: false, cost: 0, tok, errText: '', ...(run.turnId && { turnId: run.turnId }), ...(contextLost && { contextLost }) };
    } catch (e) {
      flushBuf();
      failed = !run.stopped;
      errText = e.message || 'Codex 执行失败';
      if (failed) onSys?.(errText, { err: true });
      return { ok: false, failed, cost: 0, tok, errText, ...(contextLost && { contextLost }) };
    } finally {
      if (client) await client.close().catch(() => { /* 已关闭 */ });
    }
  }

  async function runTurn(ctx) {
    const driver = DRIVERS[ctx.executor];
    if (!driver) throw fault(400, '不支持的执行者：' + ctx.executor);
    if (driver.protocol === 'claude-stream') return runClaudeTurn(ctx);
    if (driver.protocol === 'acp') return runAcpTurn(ctx);
    if (driver.protocol === 'codex-app-server') return runCodexTurn(ctx);
    throw fault(400, '不支持的协议：' + driver.protocol);
  }

  function close(extraProcs = []) {
    closed = true;
    const exits = [...[...ctxProcs.values()].map((e) => e && e.proc), ...activeProbeProcs, ...extraProcs].filter(Boolean).map(waitExit);
    for (const sid of [...ctxProcs.keys()]) {
      cancelContextProbe(sid);
    }
    for (const p of [...activeProbeProcs]) {
      killProc(p);
    }
    activeProbeProcs.clear();
    permHandlers.clear();
    gateHandlers.clear();
    if (permServer) {
      try { permServer.close(); } catch { /* 已关闭 */ }
      permServer = null;
      permUrl = '';
      permStarting = null;
    }
    let t;
    return Promise.race([Promise.all(exits), new Promise((r) => { t = setTimeout(r, 5000); t.unref?.(); })]).finally(() => clearTimeout(t));
  }

  // 从此处分叉（UX-C ①）：Codex 按轮（thread/fork + lastTurnId，含这一轮；12-10 实测 0.171.0）；
  // 反重力只能整份复制（ACP session/fork），调用方保证只从最后一轮分叉。Claude 走 code-fork.js 截会话文件，不经这里。
  async function forkSession({ executor, slot = 'default', cwd, sid, turnId = '' }) {
    const d = DRIVERS[executor];
    if (!d) throw fault(400, '未知执行者');
    const SID = /^[\w-]{1,128}$/;
    if (!SID.test(sid || '')) throw fault(409, '这个会话还没有会话号，分叉不了');
    const { bin, reason } = resolveBinInfo(executor);
    if (!bin) throw fault(400, reason || '本机未找到 ' + d.name + ' CLI');
    const env = buildExecutorEnv(executor, slot);
    if (d.protocol === 'codex-app-server') {
      if (!SID.test(turnId || '')) throw fault(409, '那一轮没记下轮号，分叉不了');
      const client = openCodex({ command: bin, args: ['app-server'], cwd, env, spawn, redact, requestTimeout: 60e3 });
      try {
        await client.initialize();
        const r = await client.request('thread/fork', { threadId: sid, lastTurnId: turnId, excludeTurns: true });
        const id = r?.thread?.id;
        if (!SID.test(id || '')) throw fault(502, 'Codex 没回新会话号');
        return { sid: id };
      } finally { void client.close().catch(() => { /* 不等它退：关闭计时器不占事件循环 */ }); }
    }
    if (d.protocol === 'acp') {
      const client = openAcp({ command: acpCommandOf(bin), args: capsOf(executor).acp.command, cwd, env, spawn, permissionTimeout: 0, redact, onUpdate() {} });
      try {
        await client.initialize();
        const r = await client.forkSession({ sessionId: sid, cwd, mcpServers: [] });
        const id = r?.sessionId;
        if (!SID.test(id || '')) throw fault(502, d.name + ' 没回新会话号');
        return { sid: id };
      } finally { void client.close().catch(() => { /* 不等它退：关闭计时器不占事件循环 */ }); }
    }
    throw fault(400, d.name + ' 不走这条分叉路');
  }

  return {
    resolveBinInfo,
    forkSession,
    resolveBin,
    directCommand,
    acpCommandOf,
    buildExecutorEnv,
    probeExecutorCli,
    gateSupport,
    probeAcpAvailableModes,
    getCachedClaudeToolsProbe,
    probeClaudeDefaultTools,
    probeClaudeCommands,
    ensurePermProbed,
    ensureAllProbed,
    permModesFor,
    validatePermMode,
    validateEffort,
    validateModel,
    listCaps,
    ensurePermServer,
    registerPermHandler,
    unregisterPermHandler,
    runClaudeTurn,
    fetchClaudeContextBreakdown,
    runAcpTurn,
    runCodexTurn,
    runTurn,
    killProc,
    cancelContextProbe,
    close,
    _t: {
      probeCache,
      defaultToolsCache,
      ctxProcs,
      activeProbeProcs,
      ensurePermServer,
      resolveBinInfo,
      permModesFor,
    },
  };
}

module.exports = {
  createCodeDriver,
  waitStartup,
  toolOutputText,
  stepExtras,
  claudeCommandList,
  acpCommandList,
  loadTurnImages,
  IMAGE_MIMES,
  DRIVERS,
  EFFORTS,
  VALID_PERM_MODES,
  FORBIDDEN_PERM_MODES,
  MUTATING_CLAUDE_TOOLS,
  EDIT_CLAUDE_TOOLS,
  CLAUDE_TASK_TOOLS,
  CLAUDE_TASK_TOOL_SET,
  NON_CLAUDE_BREAKDOWN_REASON,
  MODEL_RE,
  IMAGE_EXT_RE,
  classifyTool,
  extractFilePath,
  extractFilePaths,
  approvalMismatch,
  autoEditMismatch,
  hasPathExpansion,
  isPathInsideCwd,
  relToCwd,
  extractCodexApprovalFiles,
  parseContextReport,
  parseContextBreakdown,
  parseAgyHelpModes,
  extractToolResultText,
  defaultContextMax,
  isExecSpec,
  binKeyOf,
  isSessionMissingError,
  dirExists,
  waitExit,
};
