'use strict';
const path = require('node:path');
const { canonical } = require('./platform/paths.js');
const { TOOLS } = require('./flow-mcp.js');
const { isPrivatePath } = require('./actions.js');
const { redactStyle } = require('./flow-private-output.js');
const names = new Set(TOOLS.map(tool => tool.name));
// 反重力调工作流 MCP 工具的权限请求有两种写法：旧版 kind=other、标题「Run mcp_flow_<名>」；
// 1.5.x（12-09 实测 1.5.27）改成 kind=execute、标题「MCP Tool <名>」、rawInput 带 ServerName / ToolName。
// 只认自家 flow 服务里登记过的工具；新写法要求标题和 rawInput 指向同一个工具，别的 MCP 服务一律不放。
function flowTool(call) {
  const title = typeof call?.title === 'string' ? call.title : '';
  if (call?.kind === 'other' && title.startsWith('Run mcp_flow_')) {
    const name = title.slice('Run mcp_flow_'.length);
    return names.has(name) ? name : '';
  }
  const raw = call?.rawInput;
  if (call?.kind === 'execute' && raw && raw.ServerName === 'flow' && typeof raw.ToolName === 'string' &&
      names.has(raw.ToolName) && title === 'MCP Tool ' + raw.ToolName) return raw.ToolName;
  return '';
}
const kinds = new Set(['other', 'read', 'search', 'edit', 'execute', 'delete', 'move', 'fetch', 'think', 'switch_mode']);
// 调用者提供控制面的目录快照；默认 HOME 不能隐式变成项目根。
function projectAccess({ home, cwd, registered, configDirs, slotDirs, opencodeData }) {
  const roots = [...(path.relative(home, cwd) ? [cwd] : []), ...registered].filter(d => typeof d === 'string' && path.isAbsolute(d));
  const denied = [...configDirs, ...slotDirs, opencodeData, ...['.ssh', '.agy-homes', '.claude', '.codex', '.gemini', '.grok',
    '.cursor', '.config/cursor', '.local/share/opencode', '.config/opencode', '.claude.json'].map(dir => path.join(home, dir))];
  return { roots, denied };
}
function contains(root, file) {
  const rel = path.relative(root, file);
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}
// 无日志副作用；调用者只记返回的审计字段。不存在的路径只解析到最近的普通祖先。
function decide(call, { roots, denied, resolve = canonical }) {
  const kind = kinds.has(call?.kind) ? call.kind : 'unknown';
  const result = (allow, rule, location = '项目外') => ({ kind, allow, rule, location });
  if (kind === 'other' || kind === 'execute' && call.rawInput?.ServerName !== undefined) {
    const tool = flowTool(call);
    return result(Boolean(tool), 3, tool ? 'flow 工具' : 'MCP');
  }
  if (!['read', 'search'].includes(kind)) return result(false, 4);
  if (!Array.isArray(call.locations) || !call.locations.length) return result(false, 1);
  const relative = [];
  try {
    for (const loc of call.locations) {
      const file = loc?.path;
      if (typeof file !== 'string' || !path.isAbsolute(file) || file.includes('\0') || file.split(/[\\/]/).includes('..')) return result(false, 1);
      if (process.platform === 'win32' && (!/^[a-z]:[\\/]/i.test(file) || file.slice(2).includes(':') || file.split(/[\\/]/).some(p => /[. ]$/.test(p)))) return result(false, 1);
      const real = resolve(file);
      const root = roots.filter(Boolean).map(d => resolve(d)).find(dir => contains(dir, real));
      const relFromRoot = root ? path.relative(root, real).split(path.sep).join('/') : '';
      const location = root ? redactStyle(path.relative(root, real) || '.').replace(/[\r\n]/g, ' ') : '项目外';
      if ([file, real].some(p => p.split(/[\\/]/).some(part => part.toLowerCase() === '.git')) ||
          denied.filter(Boolean).some(dir => contains(dir, file) || contains(resolve(dir), real)) ||
          (relFromRoot && (isPrivatePath(relFromRoot) || isPrivatePath(path.basename(file))))) return result(false, 2, location);
      if (!root) return result(false, 1);
      relative.push(location);
    }
  } catch { return result(false, 1); }
  return result(true, 1, relative.join(', '));
}
module.exports = { decide, projectAccess, flowTool };
