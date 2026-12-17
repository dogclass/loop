'use strict';

function freeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

const platforms = ['linux', 'win32', 'darwin'];
const accounts = (homeEnv = null, supported = []) => ({ multiSlot: !!homeEnv, homeEnv, platforms: supported });
const conservative = freeze({
  name: '', roles: ['worker'], nodeAdapter: false, deviceLogin: false, loginForwardPort: null,
  resume: { supported: false, scope: 'session' }, readonly: 'outer-box-only', output: 'text', progress: null,
  accounts: accounts(), credentialFiles: [], providerCredentials: false, claudeEvents: false, loginRequired: true, gateway: false, acp: null,
  tools: null,
});
const session = { supported: true, scope: 'session' };
const defaults = {
  codex: { name: 'Codex', nodeAdapter: true, deviceLogin: true, loginForwardPort: 1455, resume: session, readonly: 'sandbox', output: 'jsonl',
    accounts: accounts('CODEX_HOME', platforms), credentialFiles: ['auth.json'],
    tools: {
      order: 2,
      format: 'toml',
      configFile: 'config.toml',
      defaultInHomeRoot: false,
      serversKey: 'mcp_servers',
      projectScope: null,
      projectScopeWhy: '这家只能全局配置（Codex 不支持项目级 MCP）',
      transports: ['stdio', 'http'],
      stdioFields: { command: 'command', args: 'args', env: 'env' },
      httpFields: { url: 'url', headers: 'http_headers' },
      loginHint: '在终端运行 codex mcp login <服务名> 完成登录',
      // 单条开关用原生字段：停用写 enabled = false
      nativeOff: { key: 'enabled', value: false },
      skills: { supported: true, dir: 'skills', ignoreNames: ['.system'] },
      sensitiveBlock: 'hold',
    } },
  claude: { name: 'Claude Code', roles: ['worker', 'master'], claudeEvents: true, nodeAdapter: true, resume: session, readonly: 'agent-mode', output: 'stream-json',
    accounts: accounts('CLAUDE_CONFIG_DIR', platforms), credentialFiles: ['.credentials.json'],
    tools: {
      order: 1,
      format: 'json',
      configFile: '.claude.json',
      fallbackConfigSubdir: '.claude',
      defaultInHomeRoot: true,
      serversKey: 'mcpServers',
      projectScope: { kind: 'json-projects', projectsKey: 'projects', serversKey: 'mcpServers', repoFile: '.mcp.json' },
      transports: ['stdio', 'http'],
      stdioFields: { type: 'stdio', command: 'command', args: 'args', env: 'env' },
      httpFields: { type: 'http', url: 'url', headers: 'headers' },
      loginHint: '在 Claude Code 中打开 /mcp 完成登录授权',
      skills: { supported: true, dir: 'skills', ignoreNames: [] },
      // Claude 插件（市场装的）：settings.json 的 enabledPlugins 里 "名字@市场": true / false 就是原生开关
      plugins: { file: 'settings.json', key: 'enabledPlugins' },
      accountConnectorsKey: 'claudeAiMcpEverConnected',
      sensitiveBlock: 'isolated',
    } },
  opencode: { name: 'OpenCode', nodeAdapter: true, resume: { supported: true, scope: 'provider' }, readonly: 'agent-mode', output: 'jsonl',
    credentialFiles: ['.local/share/opencode/auth.json'], providerCredentials: true, loginRequired: false, gateway: true },
  agy: { name: '反重力', roles: ['worker', 'master'], nodeAdapter: true, progress: 'agy-watch', acp: { command: ['acp'] },
    readonlyFileList: true, // 只读单靠 plan 模式拦命令、又没有列目录工具：附副本文件清单（remote/agy-readonly.js）
    accounts: accounts('profile-dir', ['win32']), // 新版反重力（1.5.x 起，新登录）写 -unified，老号还是不带后缀的；两个都认，取较新的（N1 ⑤ 干净账号走查实测）
    credentialFiles: ['.gemini/antigravity-cli/antigravity-oauth-token', '.gemini/antigravity-cli/antigravity-oauth-token-unified'],
    tools: {
      order: 3,
      format: 'json',
      configFile: ['.gemini', 'config', 'mcp_config.json'],
      defaultInHomeRoot: false,
      serversKey: 'mcpServers',
      projectScope: null,
      projectScopeWhy: '这家只能全局配置（反重力不支持项目级 MCP）',
      transports: ['stdio'],
      httpUnsupportedWhy: '反重力暂不支持同步远程 HTTP 型 MCP（字段格式与生效方式未确认）',
      stdioFields: { command: 'command', args: 'args', env: 'env', extra: { disabled: false } },
      httpFields: null,
      loginHint: '在反重力设置中完成登录授权',
      nativeOff: { key: 'disabled', value: true },
      skills: { supported: false, naWhy: '反重力没有 Skills；可以把说明当规则塞进去，效果要试' },
      sensitiveBlock: 'hold',
    } },
  cursor: { name: 'Cursor', resume: session, readonly: 'agent-mode', output: 'stream-json',
    credentialFiles: ['.config/cursor/auth.json', '.cursor/cli-config.json'],
    // 已保存的会话哈希使用相反次序。挂载与续接各自沿用旧顺序。
    sessionIdentityFiles: ['.cursor/cli-config.json', '.config/cursor/auth.json'] },
  grok: { name: 'Grok', resume: session, readonly: 'sandbox', output: 'stream-json', credentialFiles: ['.grok/auth.json', '.grok/config.toml'] },
};
for (const id of Object.keys(defaults)) defaults[id] = freeze({ ...conservative, ...defaults[id] });
const executorIds = Object.freeze(Object.keys(defaults));
const numericVersion = /^\d{1,5}\.\d{1,5}\.\d{1,5}$/;
const record = x => x !== null && typeof x === 'object' && !Array.isArray(x);

function defaultCaps(id) {
  return typeof id === 'string' && Object.hasOwn(defaults, id) ? defaults[id] : conservative;
}
// hello 只接受这三项。任一描述字段类型错误时沿用旧 hello。
function reportedCaps(id, raw, allowModel = () => true) {
  if (!record(raw)) return;
  const clean = {};
  if (Object.hasOwn(raw, 'resume')) {
    if (!record(raw.resume) || typeof raw.resume.supported !== 'boolean') return;
    clean.resume = { supported: defaultCaps(id).resume.supported && raw.resume.supported };
  }
  if (Object.hasOwn(raw, 'models')) {
    if (!Array.isArray(raw.models) || raw.models.length > 512) return;
    clean.models = [];
    for (const model of raw.models) {
      if (typeof model !== 'string' || !/^[\w./:=-]{1,200}$/.test(model) || model.startsWith('vpsc/') || !allowModel(model)) return;
      clean.models.push(model);
    }
  }
  if (Object.hasOwn(raw, 'version')) {
    if (typeof raw.version !== 'string' || !numericVersion.test(raw.version)) return;
    clean.version = raw.version;
  }
  return Object.keys(clean).length ? clean : undefined;
}

function capsOf(id, reported) {
  const base = defaultCaps(id);
  if (!reported) return base;
  const clean = reportedCaps(id, reported);
  if (!clean) return base;
  return freeze({ ...base, ...clean, resume: { ...base.resume, ...clean.resume } });
}
function slotsOn(id, platform) {
  return capsOf(id).accounts.platforms.includes(platform);
}
// 控制台若是从一个 Claude Code 会话里启动的，子进程会继承父会话的标记（会话号、消息管道、子会话标记……）。
// 带着 CLAUDE_CODE_CHILD_SESSION 的交互终端不写会话记录（关窗后补不回对话），消息管道还会连到父会话。
// 只去掉会话标记；用户自己配的 CLAUDE_CODE_GIT_BASH_PATH、CLAUDE_CODE_USE_BEDROCK 之类保留。
const CLAUDE_SESSION_ENV = /^(?:CLAUDECODE|CLAUDE_PID|CLAUDE_CODE_(?:CHILD_[A-Z_]+|SESSION_[A-Z_]+|MESSAGING_[A-Z_]+|ENTRYPOINT|EXECPATH))$/;
function dropClaudeSession(env) {
  for (const k of Object.keys(env)) if (CLAUDE_SESSION_ENV.test(k)) delete env[k];
  return env;
}
// 官方订阅号不吃进程环境里的全局 key / 中转地址（12-10 防封加固）：
//   - subscription（选了具体登录号）：全局 key 会抢在所选登录前生效，一律去掉
//   - 中转地址只有和 key 一起配时才是用户有意走第三方（默认号用全局 key 的老用法）；单独留着会把订阅令牌发去中转，去掉
// 账号目录里 settings.json 的 env 是这个号自己的显式配置，不在这里管。
const SUBSCRIPTION_KEYS = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'OPENAI_API_KEY', 'CODEX_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN'];
function dropGatewayEnv(env, subscription) {
  // Windows 环境变量名不分大小写，按大写名认
  const keys = (names) => Object.keys(env).filter((k) => names.includes(k.toUpperCase()));
  const has = (names) => keys(names).some((k) => env[k]);
  if (subscription) for (const k of keys(SUBSCRIPTION_KEYS)) delete env[k];
  if (!has(['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'])) for (const k of keys(['ANTHROPIC_BASE_URL'])) delete env[k];
  if (!has(['OPENAI_API_KEY', 'CODEX_API_KEY'])) for (const k of keys(['OPENAI_BASE_URL'])) delete env[k];
  return env;
}
// 账号目录里实际在用的凭据文件：列了几个名字时取存在的、较新的那个；都没有就给第一个（写入和报「没登录」都按它）
function credentialPath(executor, dir) {
  const fs = require('fs'), path = require('path');
  const files = capsOf(executor).credentialFiles.map((f) => path.join(dir, f));
  let best = files[0], at = -1;
  for (const f of files) { const st = fs.statSync(f, { throwIfNoEntry: false }); if (st?.isFile() && st.mtimeMs > at) { best = f; at = st.mtimeMs; } }
  return best;
}
module.exports = { credentialPath, capsOf, executorIds, slotsOn, reportedCaps, numericVersion, dropClaudeSession, dropGatewayEnv };
