'use strict';
// 技能与工具核心模块（节点与 VPS 共用，零外部依赖）：
// - §1 scan / matrix：三家 MCP 插件与 Skills 扫描、去重归一、参数/网址脱敏与对照表
// - §2 writeClaude / writeCodex / writeAgy / apply：按能力表局部保真写入、写前备份（留 5 份）、写后整条核对与失败回滚、同名手装保护
// - §3 checkServer：零依赖最小 MCP 客户端（stdio 内存封顶/增量解析/进程树清理并等退出 + Windows resolveSpawn + http 流式封顶/AbortController/401-403 登录态）
// - §4 Skills：安全目录名校验、二进制字节安全落盘、上限校验、目录哈希缓存、冲突检测
// - §5/§7 公共纯函数：锁版本白名单与节点端独立 payload 校验

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { capsOf, executorIds } = require('./executor-caps.js');
const proto = require('./node-proto.js');
const toml = require('./tools-toml.js');
const { editConfig } = require('./file-update.js');
const { writeText, writeJson } = require('./jsonfile.js');
const bjt = require('./time.js');
const platform = require('./platform/index.js');
const { privateOutput, redactStyle, sanitizeError } = require('./flow-private-output.js');

const UNREADABLE_MSG = '这个配置文件读不懂，先手工修好';
const SLOT_RE = /^[A-Za-z0-9_-]{1,40}$/;
// 只允许字母数字开头，允许点/下划线/短横线，禁止 . / .. / 以点开头 / 路径分隔符
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const PLUGIN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}(?:@[A-Za-z0-9][A-Za-z0-9._-]{0,79})?$/;
const SKILL_DIR_RE = NAME_RE;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const NPM_PKG_RE = /^(?:@[a-z0-9][a-z0-9._-]{0,63}\/)?[a-z0-9][a-z0-9._-]{0,127}$/;
const PYPI_PKG_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,126}[A-Za-z0-9])?$/;
// 完整三段版本号（拒绝 1.2、>=1.0、^1.0.0、latest 等；兼容 v 前缀和 +build）
const EXACT_VERSION_RE = /^[vV]?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const SHA40_RE = /^[0-9a-f]{40}$/i;
const FLOATING_TAGS = new Set(['latest', 'next', 'canary', 'beta', 'alpha', 'nightly', 'main', 'master', 'dev', 'develop', 'head', 'edge', 'trunk']);

const BACKUP_KEEP = 5;
const DEFAULT_CHECK_TIMEOUT_MS = 20000;
const MAX_CHECK_TIMEOUT_MS = 30000;
const MAX_STDIO_STDOUT_BYTES = 1024 * 1024;
const MAX_STDIO_STDERR_BYTES = 1024 * 1024;
const MAX_HTTP_BODY_BYTES = 256 * 1024;
const MAX_SKILL_FILES = 50;
const MAX_SKILL_FILE_BYTES = 1024 * 1024;
const MAX_SKILL_TOTAL_BYTES = 5 * 1024 * 1024;
const SKILL_HASH_CACHE_LIMIT = 500;
const SKILL_META_FILE = '.vpsc-meta.json';

// 命令行里可能携带密钥的选项名
const SENSITIVE_FLAG_RE = /^--?(?:[a-z0-9_-]*(?:api[-_]?key|access[-_]?token|refresh[-_]?token|auth[-_]?token|token|password|passwd|pwd|secret|credential|private[-_]?key|connection[-_]?string|dsn|authorization|cookie)|key|bearer|auth|pat)$/i;
// Windows cmd.exe 无法安全转义的元字符（遇之拒跑）
const WIN_CMD_UNSAFE_RE = /[\r\n\0&|<>^%"!]/;

let backupSeq = 0;
const skillHashCache = new Map();

function fault(status, message, extra) {
  return Object.assign(new Error(message), { status, ...extra });
}

function platformImpl(hostPlatform = process.platform) {
  return hostPlatform === 'win32' ? require('./platform/win32.js') : require('./platform/linux.js');
}

function pathLibFor(hostPlatform = process.platform, samplePath = '') {
  if (hostPlatform === 'win32' && (!samplePath || /^[A-Za-z]:[\\/]/.test(samplePath) || samplePath.includes('\\'))) {
    return path.win32;
  }
  return path;
}

function toolIds() {
  return executorIds
    .filter(id => Boolean(capsOf(id).tools))
    .sort((a, b) => (capsOf(a).tools.order || 99) - (capsOf(b).tools.order || 99));
}

function isSupportedTool(id) {
  return typeof id === 'string' && Boolean(capsOf(id).tools);
}

// ---------------------------------------------------------------- 密钥与参数脱敏

function redactStyleToStars(text) {
  const s = String(text ?? '');
  if (!privateOutput(s)) return s;
  return redactStyle(s).replace(/\[已打码\]/g, '***');
}

const URL_SECRET_PARAM_RE = /(?:key|token|secret|pass(?:word|wd)?|pwd|auth|credential|sig|signature|jwt|bearer|pat)/i;

function extractUrlSecrets(rawUrl) {
  const out = [];
  const s = String(rawUrl || '').trim();
  if (!s) return out;
  try {
    const u = new URL(s);
    if (u.username) {
      try { out.push(decodeURIComponent(u.username)); } catch { /* 保留原文 */ }
      out.push(u.username);
    }
    if (u.password) {
      try { out.push(decodeURIComponent(u.password)); } catch { /* 保留原文 */ }
      out.push(u.password);
    }
    for (const [k, v] of u.searchParams.entries()) {
      if (v && URL_SECRET_PARAM_RE.test(k)) {
        out.push(v);
        const enc = encodeURIComponent(v);
        if (enc !== v) out.push(enc);
      }
    }
  } catch { /* 非法 URL 时由 maskEmbeddedUrls 兜底 */ }
  return [...new Set(out.filter(v => typeof v === 'string' && v.length > 0))];
}

function scrubSecrets(text, secretValues = []) {
  let out = String(text ?? '');
  for (const val of secretValues) {
    if (typeof val !== 'string' || !val) continue;
    out = out.split(val).join('***');
    const escaped = JSON.stringify(val).slice(1, -1);
    if (escaped && escaped !== val) out = out.split(escaped).join('***');
  }
  return redactStyleToStars(maskEmbeddedUrls(out));
}

function maskEmbeddedUrls(text) {
  let out = String(text ?? '');
  // 替换任意 scheme://user:pass@host 里的凭据部分
  out = out.replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/@\s]+)@/g, '$1***@');
  // 替换 URL 查询串 ?... 为 ?***
  out = out.replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s?#'"]+)\?[^\s#'"]*/g, '$1?***');
  return out;
}

function sanitizeUrlForPublic(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    const hadAuth = Boolean(u.username || u.password);
    const hadQuery = Boolean(u.search);
    u.username = '';
    u.password = '';
    u.search = '';
    u.hash = '';
    let base = u.toString();
    if (hadAuth) base = base.replace(/^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)/, '$1***@');
    if (hadQuery) base += '?***';
    return redactStyleToStars(base);
  } catch {
    return redactStyleToStars(maskEmbeddedUrls(s));
  }
}

// 名字像密钥的变量（docker -e、env 命令前缀、KEY=值 这类写法里用）
const SECRET_NAME_RE = /(?:key|token|secret|pass(?:word|wd)?|pwd|auth|credential|cookie|session|dsn|bearer|pat)$/i;
// 「名=值」参数：全大写的名字按环境变量看，值一律遮；其他写法只遮名字像密钥的
function maskAssignment(a, force = false) {
  const m = /^([A-Za-z_][A-Za-z0-9_.-]*)=(.+)$/s.exec(a);
  if (!m) return null;
  return force || /^[A-Z_][A-Z0-9_]*$/.test(m[1]) || SECRET_NAME_RE.test(m[1]) ? `${m[1]}=***` : null;
}
// 请求头参数「Name: 值」只留名字
const maskHeader = a => { const m = /^([A-Za-z0-9-]+)\s*[:=]/.exec(a); return m ? `${m[1]}: ***` : '***'; };
const ENV_FLAG_RE = /^(?:-e|--env)$/;
const HEADER_FLAG_RE = /^(?:-H|--header|--headers)$/;

function sanitizeArgsForPublic(args) {
  if (!Array.isArray(args)) return [];
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const a = String(args[i]);
    // docker run -e KEY=值、--env KEY=值、--header "X-Api-Key: 值"：后一个参数里的值不出节点
    if ((ENV_FLAG_RE.test(a) || HEADER_FLAG_RE.test(a)) && i + 1 < args.length) {
      const next = String(args[++i]);
      out.push(a, HEADER_FLAG_RE.test(a) ? maskHeader(next) : (maskAssignment(next, true) || next));
      continue;
    }
    const joined = /^(--env|--header|--headers)=(.*)$/s.exec(a);
    if (joined) { out.push(`${joined[1]}=${joined[1] === '--env' ? (maskAssignment(joined[2], true) || joined[2]) : maskHeader(joined[2])}`); continue; }
    // env KEY=值 npx …、KEY=值 这类不带横线的写法
    if (!a.startsWith('-')) { const masked = maskAssignment(a); if (masked) { out.push(masked); continue; } }
    // --api-key=值、--api-key:值、/password:值
    const sep = /^((?:--?|\/)[A-Za-z0-9_-]+)[=:](.+)$/s.exec(a);
    if (sep && SENSITIVE_FLAG_RE.test(sep[1].replace(/^\//, '--'))) { out.push(`${sep[1]}=***`); continue; }
    const eqIdx = a.indexOf('=');
    if (eqIdx > 0 && a.startsWith('-')) {
      const flag = a.slice(0, eqIdx);
      if (SENSITIVE_FLAG_RE.test(flag)) {
        out.push(`${flag}=***`);
        continue;
      }
    }
    if (a.startsWith('-') && SENSITIVE_FLAG_RE.test(a) && i + 1 < args.length) {
      out.push(a);
      out.push('***');
      i++;
      continue;
    }
    out.push(redactStyleToStars(maskEmbeddedUrls(a)));
  }
  return out;
}

// ---------------------------------------------------------------- 包名、版本号与锁版本白名单（控制面与节点共用）

function isValidNpmPackageName(name) {
  const s = String(name || '');
  if (!NPM_PKG_RE.test(s)) return false;
  if (s.includes('..') || s.endsWith('.')) return false;
  if (s.startsWith('@')) {
    const [scope, pkg] = s.split('/');
    if (!scope || !pkg || pkg.startsWith('.') || pkg.startsWith('-') || pkg.endsWith('.')) return false;
  } else if (s.startsWith('.') || s.startsWith('-')) {
    return false;
  }
  return true;
}

function isValidPypiPackageName(name) {
  const s = String(name || '');
  return PYPI_PKG_RE.test(s) && !s.includes('..');
}

function normalizePypiName(name) {
  return String(name || '').trim().toLowerCase().replace(/[-_.]+/g, '-');
}

function normalizePinnedVersion(v) {
  const s = String(v || '').trim();
  return /^v(?=\d)/i.test(s) ? s.slice(1) : s;
}

function semverComparePin(v) {
  const norm = normalizePinnedVersion(v);
  const plus = norm.indexOf('+');
  return plus >= 0 ? norm.slice(0, plus) : norm;
}

function samePinnedVersion(a, b) {
  const sa = semverComparePin(a), sb = semverComparePin(b);
  return Boolean(sa && sb && sa === sb);
}

function isExactVersion(v) {
  const s = String(v || '').trim();
  if (!s || s.length > 64) return false;
  if (FLOATING_TAGS.has(s.toLowerCase())) return false;
  if (/[*^~<>|=\s]/.test(s)) return false;
  return EXACT_VERSION_RE.test(s);
}

function isSafeRepoName(repo) {
  const s = String(repo || '').trim();
  const parts = s.split('/');
  if (parts.length !== 2) return false;
  const [owner, name] = parts;
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/.test(owner)) return false;
  if (!/^[A-Za-z0-9_.-]{1,100}$/.test(name) || name === '.' || name === '..' || name.includes('..')) return false;
  return true;
}

function isSafeSubdir(subdir) {
  const s = String(subdir ?? '');
  if (!s) return true;
  if (s.includes('\\') || s.startsWith('/') || s.endsWith('/')) return false;
  const segs = s.split('/');
  if (segs.length > 16) return false;
  return segs.every(seg => seg.length > 0 && seg !== '.' && seg !== '..' && !seg.includes('\0'));
}

function isSafeSkillDirName(dirName) {
  const s = String(dirName || '');
  return SKILL_DIR_RE.test(s) && s !== '.' && s !== '..' && !s.startsWith('.') && !s.includes('/') && !s.includes('\\');
}

function checkPlainObject(val, label) {
  if (!val || typeof val !== 'object' || Array.isArray(val)) throw fault(400, `${label} 格式无效`);
}

function checkAllowedKeys(obj, allowed, label) {
  checkPlainObject(obj, label);
  const set = new Set(allowed);
  for (const k of Object.keys(obj)) {
    if (!set.has(k)) throw fault(400, `${label} 包含不允许的字段：${k}`);
  }
}

function validateEnvObject(env) {
  if (env === undefined) return;
  checkPlainObject(env, 'env');
  const keys = Object.keys(env);
  if (keys.length > 64) throw fault(400, '环境变量数量超过上限');
  for (const k of keys) {
    if (!ENV_KEY_RE.test(k)) throw fault(400, '环境变量名无效：' + k.slice(0, 40));
    if (typeof env[k] !== 'string' || env[k].length > 8192) throw fault(400, '环境变量值无效');
  }
}

function validateHeadersObject(headers) {
  if (headers === undefined) return;
  checkPlainObject(headers, 'headers');
  const keys = Object.keys(headers);
  if (keys.length > 20) throw fault(400, '请求头数量超过上限');
  for (const k of keys) {
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(k)) throw fault(400, '请求头名无效');
    if (typeof headers[k] !== 'string' || headers[k].length > 4096 || /[\r\n]/.test(headers[k])) {
      throw fault(400, '请求头值无效');
    }
  }
}

// 锁版本白名单（忽略请求里的 pin / trust 字段，由服务端从命令 / commit 亲自解析）
function parsePinnedInstallSpec(spec) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    throw fault(400, '缺少安装规格');
  }
  const kind = spec.kind === 'skill' ? 'skill' : (spec.kind === undefined || spec.kind === 'mcp' ? 'mcp' : '');
  if (!kind) throw fault(400, '不支持的规格类型');

  if (kind === 'skill') {
    checkAllowedKeys(spec, ['kind', 'name', 'dirName', 'repo', 'commit', 'subdir', 'files', 'filePaths', 'trust', 'pin'], 'spec');
    const dirName = String(spec.dirName || spec.name || '').trim();
    if (!isSafeSkillDirName(dirName)) throw fault(400, 'Skill 目录名无效');
    const commit = String(spec.commit || '').trim();
    if (!SHA40_RE.test(commit)) {
      throw fault(400, '要锁定版本：Skill 必须锁到 40 位提交号，不能用分支名');
    }
    if (spec.repo !== undefined && !isSafeRepoName(spec.repo)) throw fault(400, 'GitHub 仓库名无效');
    if (spec.subdir !== undefined && !isSafeSubdir(spec.subdir)) throw fault(400, 'Skill 子目录路径无效');
    return {
      kind: 'skill',
      name: String(spec.name || dirName).trim().slice(0, 80),
      dirName,
      commit: commit.toLowerCase(),
      pin: commit.slice(0, 12).toLowerCase(),
      repo: spec.repo ? String(spec.repo).trim() : '',
      subdir: spec.subdir ? String(spec.subdir).trim() : '',
    };
  }

  checkAllowedKeys(spec, ['kind', 'name', 'transport', 'command', 'args', 'url', 'headers', 'repo', 'trust', 'pin'], 'spec');
  const name = String(spec.name || '').trim();
  if (!NAME_RE.test(name)) throw fault(400, '服务名称无效');
  if (spec.repo !== undefined && spec.repo !== '' && !isSafeRepoName(spec.repo)) throw fault(400, 'GitHub 仓库名无效');
  validateHeadersObject(spec.headers);

  const hasCmd = typeof spec.command === 'string' && spec.command.trim().length > 0;
  const hasUrl = typeof spec.url === 'string' && spec.url.trim().length > 0;
  const transport = spec.transport || (hasUrl && !hasCmd ? 'http' : 'stdio');
  if (!['stdio', 'http'].includes(transport)) throw fault(400, '不支持的传输类型');

  // 形态 3：http(s) 远程服务
  if (transport === 'http') {
    if (hasCmd) throw fault(400, '远程 HTTP 服务不能同时提供 command');
    const url = String(spec.url || '').trim();
    if (!url || /[\r\n\s]/.test(url)) throw fault(400, '远程 MCP 地址无效');
    let parsedUrl;
    try { parsedUrl = new URL(url); } catch { throw fault(400, '远程 MCP 地址必须是有效的 http(s) 链接'); }
    if (!['http:', 'https:'].includes(parsedUrl.protocol)) throw fault(400, '远程 MCP 地址必须是 http(s) 链接');
    if (/@latest\b/i.test(url)) throw fault(400, '要锁定版本：地址不能带 @latest');
    return {
      kind: 'mcp',
      name,
      transport: 'http',
      url,
      pin: 'http',
      canonicalKey: 'mcp:http:' + canonicalHttpUrl(url),
    };
  }

  // stdio 白名单：只接受 npx -y <包>@<完整版本号> [参数] 和 uvx <包>==<完整版本号> [参数]
  if (hasUrl) throw fault(400, 'stdio 服务不能同时提供 url');
  const command = String(spec.command || '').trim();
  if (!Array.isArray(spec.args) || spec.args.length > 64) {
    throw fault(400, '要锁定版本：仅支持 npx -y <包>@<完整版本号>、uvx <包>==<完整版本号> 或 http(s) 远程服务');
  }
  const args = spec.args.map(a => {
    if (typeof a !== 'string' || a.length > 500 || /[\r\n\0]/.test(a)) throw fault(400, '启动参数无效');
    return a;
  });

  if (command === 'npx') {
    if (args.length < 2 || args[0] !== '-y') {
      throw fault(400, '要锁定版本：npx 安装必须采用 npx -y <包名>@<完整版本号> 写法');
    }
    const pkgSpec = args[1];
    if (pkgSpec.startsWith('-') || /^(?:https?:|file:|git\+|github:)/i.test(pkgSpec) || /\.(?:tgz|tar\.gz)$/i.test(pkgSpec)) {
      throw fault(400, '要锁定版本：不允许 tarball、网址、Git 或非法包名');
    }
    const lastAt = pkgSpec.lastIndexOf('@');
    if (lastAt <= 0 || (pkgSpec.startsWith('@') && lastAt <= pkgSpec.indexOf('/'))) {
      throw fault(400, '要锁定版本：npx 包必须带完整版本号（如 @scope/pkg@1.2.3）');
    }
    const pkg = pkgSpec.slice(0, lastAt);
    const ver = pkgSpec.slice(lastAt + 1);
    if (!isValidNpmPackageName(pkg)) {
      throw fault(400, '要锁定版本：npm 包名格式无效');
    }
    if (!isExactVersion(ver)) {
      throw fault(400, '要锁定版本：必须使用完整三段版本号（禁止 @latest、范围符或简写版本）');
    }
    for (const extra of args.slice(2)) {
      if (/@(?:latest|next|canary|main|master)\b/i.test(extra)) {
        throw fault(400, '要锁定版本：参数中不允许浮动标签');
      }
    }
    return {
      kind: 'mcp',
      name,
      transport: 'stdio',
      runner: 'npx',
      packageName: pkg,
      command,
      args,
      pin: normalizePinnedVersion(ver),
      canonicalKey: `mcp:stdio:npx:${pkg.toLowerCase()}`,
    };
  }

  if (command === 'uvx') {
    if (args.length < 1) {
      throw fault(400, '要锁定版本：uvx 安装必须采用 uvx <包名>==<完整版本号> 写法');
    }
    const pkgSpec = args[0];
    if (pkgSpec.startsWith('-') || /^(?:https?:|file:|git\+|github:)/i.test(pkgSpec)) {
      throw fault(400, '要锁定版本：不允许网址、Git 或以 - 开头的参数');
    }
    const m = /^([A-Za-z0-9](?:[A-Za-z0-9._-]{0,126}[A-Za-z0-9])?)==(.+)$/.exec(pkgSpec);
    if (!m) {
      throw fault(400, '要锁定版本：uvx 包必须使用 == 锁定完整版本号（如 pkg==1.2.3）');
    }
    const pkg = m[1];
    const ver = m[2];
    if (!isValidPypiPackageName(pkg)) {
      throw fault(400, '要锁定版本：PyPI 包名格式无效');
    }
    if (!isExactVersion(ver)) {
      throw fault(400, '要锁定版本：必须使用完整三段版本号（禁止范围符或浮动标签）');
    }
    for (const extra of args.slice(1)) {
      if (/@(?:latest|next|canary|main|master)\b/i.test(extra)) {
        throw fault(400, '要锁定版本：参数中不允许浮动标签');
      }
    }
    return {
      kind: 'mcp',
      name,
      transport: 'stdio',
      runner: 'uvx',
      packageName: normalizePypiName(pkg),
      command,
      args,
      pin: normalizePinnedVersion(ver),
      canonicalKey: `mcp:stdio:uvx:${normalizePypiName(pkg)}`,
    };
  }

  throw fault(400, '要锁定版本：仅支持 npx -y <包>@<完整版本号>、uvx <包>==<完整版本号> 或 http(s) 远程服务');
}

function validateSkillFilesList(files) {
  if (!Array.isArray(files) || files.length === 0) throw fault(400, '缺少 Skill 文件清单');
  if (files.length > MAX_SKILL_FILES) {
    throw fault(400, `Skill 文件数量超过上限（最多 ${MAX_SKILL_FILES} 个，当前 ${files.length} 个）`);
  }
  let totalBytes = 0;
  let hasSkillMd = false;
  const seen = new Set();
  for (const f of files) {
    if (!f || typeof f !== 'object' || Array.isArray(f)) throw fault(400, 'Skill 文件项格式无效');
    const norm = String(f.path || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (!norm || norm.includes('\0') || norm.split('/').some(seg => !seg || seg === '.' || seg === '..') || norm === SKILL_META_FILE) {
      throw fault(400, 'Skill 文件路径无效');
    }
    if (seen.has(norm)) throw fault(400, 'Skill 文件路径重复：' + norm);
    seen.add(norm);
    if (norm === 'SKILL.md') hasSkillMd = true;
    const buf = skillFileBuffer(f);
    if (buf.length > MAX_SKILL_FILE_BYTES) {
      throw fault(400, `Skill 单个文件超过上限（最大 1 MB）：${norm}`);
    }
    totalBytes += buf.length;
    if (totalBytes > MAX_SKILL_TOTAL_BYTES) {
      throw fault(400, 'Skill 总大小超过上限（最大 5 MB）');
    }
  }
  if (!hasSkillMd) throw fault(400, '缺少 SKILL.md');
}

function skillFileBuffer(f) {
  if (Buffer.isBuffer(f.buffer)) return f.buffer;
  if (typeof f.contentBase64 === 'string') return Buffer.from(f.contentBase64, 'base64');
  return Buffer.from(String(f.content ?? ''), 'utf8');
}

// 用与实际落盘相同的解码规则重建 Git blob 标识。路径保留原始大小写与分隔符。
function skillManifest(files) {
  validateSkillFilesList(files);
  return files.map(f => {
    const bytes = skillFileBuffer(f);
    const blob = crypto.createHash('sha1').update('blob ' + bytes.length + '\0').update(bytes).digest('hex');
    return [f.path, blob];
  });
}

// 节点端和控制面共用的 apply payload 独立校验
// 无签名的目录检查只能接收无凭据、锁版本的 MCP 规格，实际运行限定在执行机沙箱。
function validateCatalogProbe(payload) {
  checkAllowedKeys(payload, ['spec'], 'tools-probe');
  const spec = payload.spec;
  checkAllowedKeys(spec, ['kind', 'name', 'command', 'args', 'transport', 'url', 'repo'], 'tools-probe.spec');
  if (spec.kind !== 'mcp' || Buffer.byteLength(JSON.stringify(spec)) > 8192) throw fault(400, '目录检查规格无效');
  const parsed = parsePinnedInstallSpec(spec);
  if (parsed.transport === 'http') {
    const url = new URL(parsed.url);
    if (url.protocol !== 'https:' || url.username || url.password || parsed.url.length > 1500) throw fault(400, '远程检查地址无效');
  }
  return parsed;
}

function validateApplyPayload(payload) {
  checkAllowedKeys(payload, [
    'action', 'key', 'name', 'from', 'to', 'accounts', 'project', 'env', 'spec', 'overwrite',
    'resolvedMeta', 'skillFiles', 'windowAction', 'windowId', 'windowProof', 'node', 'tool', 'slot',
  ], 'tools-apply');
  const action = String(payload.action || '');
  if (!['sync', 'install', 'remove', 'upgrade', 'restore', 'enable', 'disable'].includes(action)) {
    throw fault(400, '不支持的操作类型：' + action);
  }
  if (action === 'enable' || action === 'disable') {
    checkAllowedKeys(payload, ['action', 'key', 'to', 'accounts', 'project', 'windowAction', 'windowId', 'windowProof', 'node'], 'tools-toggle');
    if (!payload.key || typeof payload.key !== 'string' || payload.key.length > 300) throw fault(400, 'key 字段无效');
    if (payload.project !== undefined && (typeof payload.project !== 'string' || payload.project.length > 500)) throw fault(400, 'project 字段无效');
  }
  if (action === 'restore') {
    checkAllowedKeys(payload, ['action','key','tool','windowAction','windowId','windowProof','node'], 'tools-restore');
    if (!payload.key || typeof payload.key !== 'string' || payload.key.length > 300 || payload.tool !== undefined && !isSupportedTool(payload.tool)) throw fault(400, '恢复参数无效');
    return;
  }
  if (payload.to !== undefined) {
    if (!Array.isArray(payload.to) || payload.to.length > 16) throw fault(400, '目标执行者列表无效');
    for (const t of payload.to) if (!isSupportedTool(t)) throw fault(400, '不支持的目标执行者：' + t);
  }
  if (payload.from !== undefined && !isSupportedTool(payload.from)) throw fault(400, '不支持的源执行者：' + payload.from);
  if (payload.accounts !== undefined) {
    if (Array.isArray(payload.accounts)) {
      if (payload.accounts.length > 64) throw fault(400, '账号列表过长');
      for (const s of payload.accounts) if (typeof s !== 'string' || !SLOT_RE.test(s)) throw fault(400, '账号名无效');
    } else if (payload.accounts && typeof payload.accounts === 'object') {
      for (const [toolId, slots] of Object.entries(payload.accounts)) {
        if (!isSupportedTool(toolId) || !Array.isArray(slots) || slots.length > 64) throw fault(400, '账号映射无效');
        for (const s of slots) if (typeof s !== 'string' || !SLOT_RE.test(s)) throw fault(400, '账号名无效');
      }
    } else {
      throw fault(400, 'accounts 字段无效');
    }
  }
  if (payload.overwrite !== undefined && typeof payload.overwrite !== 'boolean') throw fault(400, 'overwrite 字段无效');
  validateEnvObject(payload.env);
  if (payload.resolvedMeta !== undefined) {
    checkAllowedKeys(payload.resolvedMeta, ['trust', 'pin', 'commit', 'repo', 'subdir', 'catalogId'], 'resolvedMeta');
    if (payload.resolvedMeta.catalogId !== undefined && (typeof payload.resolvedMeta.catalogId !== 'string' || payload.resolvedMeta.catalogId.length > 120 || !/^(?:own:)?[A-Za-z0-9._-]+$/.test(payload.resolvedMeta.catalogId))) throw fault(400,'目录 id 无效');
    if (payload.resolvedMeta.trust !== undefined && !['official', 'registry', 'community', 'local'].includes(payload.resolvedMeta.trust)) {
      throw fault(400, 'resolvedMeta.trust 无效');
    }
  }
  if (action === 'install' || action === 'upgrade') {
    const parsed = parsePinnedInstallSpec(payload.spec);
    if (parsed.kind === 'skill') {
      const files = payload.skillFiles || payload.spec?.files;
      validateSkillFilesList(files);
    }
    return parsed;
  }
  if (payload.key !== undefined && (typeof payload.key !== 'string' || payload.key.length > 300)) throw fault(400, 'key 字段无效');
  if (payload.name !== undefined && (typeof payload.name !== 'string' || !NAME_RE.test(payload.name))) throw fault(400, 'name 字段无效');
  return null;
}

function validateCheckPayload(payload) {
  checkAllowedKeys(payload, [
    'tool', 'key', 'name', 'slot', 'project', 'timeoutMs',
    'windowAction', 'windowId', 'windowProof', 'node', 'to', 'from', 'overwrite', 'spec', 'env',
  ], 'tools-check');
  if (!isSupportedTool(payload.tool)) throw fault(400, '不支持的执行者：' + payload.tool);
  if (payload.slot !== undefined && (typeof payload.slot !== 'string' || !SLOT_RE.test(payload.slot))) {
    throw fault(400, '账号名无效');
  }
  if (payload.key !== undefined && (typeof payload.key !== 'string' || payload.key.length > 300)) throw fault(400, 'key 字段无效');
  if (payload.name !== undefined && (typeof payload.name !== 'string' || !NAME_RE.test(payload.name))) throw fault(400, 'name 字段无效');
  const rawTimeout = payload.timeoutMs;
  const timeoutMs = Number.isSafeInteger(rawTimeout) && rawTimeout > 0
    ? Math.min(MAX_CHECK_TIMEOUT_MS, Math.max(200, rawTimeout))
    : DEFAULT_CHECK_TIMEOUT_MS;
  return { timeoutMs };
}

// ---------------------------------------------------------------- §1 身份归一与扫描

function canonicalHttpUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || ''));
    const pathname = u.pathname.replace(/\/+$/, '') || '/';
    return `${u.protocol.toLowerCase()}//${u.host.toLowerCase()}${pathname}`;
  } catch {
    return String(rawUrl || '').split('?')[0].split('#')[0].replace(/\/+$/, '').toLowerCase();
  }
}

function normalizeBinaryName(cmd) {
  const base = path.posix.basename(String(cmd || '').trim().replace(/\\/g, '/'));
  return base.replace(/\.(?:exe|cmd|bat|ps1|sh)$/i, '').toLowerCase();
}

function unwrapShellCommand(command, args) {
  let cmd = String(command || '').trim();
  let list = Array.isArray(args) ? args.map(x => String(x)) : [];
  const bin = normalizeBinaryName(cmd);
  if ((bin === 'cmd' || bin === 'sh' || bin === 'bash') && list.length >= 2 && /^\/[ck]$|^-c$/i.test(list[0])) {
    if (list.length === 2 && /\s/.test(list[1])) {
      const tokens = list[1].trim().split(/\s+/);
      cmd = tokens[0];
      list = tokens.slice(1);
    } else {
      cmd = list[1];
      list = list.slice(2);
    }
  } else if (bin === 'env' && list.length >= 1) {
    let i = 0;
    while (i < list.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(list[i])) i++;
    if (i < list.length) {
      cmd = list[i];
      list = list.slice(i + 1);
    }
  }
  return { command: cmd, args: list };
}

function parsePackageSpec(spec) {
  const s = String(spec || '').trim();
  if (!s) return { pkg: '', pin: '' };
  const pyMatch = /^([A-Za-z0-9_.-]+)(?:==|===|>=|<=|~=|!=)(.+)$/.exec(s);
  if (pyMatch) return { pkg: pyMatch[1], pin: normalizePinnedVersion(pyMatch[2]) };
  if (s.startsWith('@')) {
    const slash = s.indexOf('/');
    if (slash > 0) {
      const at = s.indexOf('@', slash + 1);
      if (at > slash) return { pkg: s.slice(0, at), pin: normalizePinnedVersion(s.slice(at + 1)) };
    }
    return { pkg: s, pin: '' };
  }
  const at = s.indexOf('@');
  if (at > 0) return { pkg: s.slice(0, at), pin: normalizePinnedVersion(s.slice(at + 1)) };
  return { pkg: s, pin: '' };
}

function canonicalMcpIdentity({ transport, command, args, url, name }) {
  if (transport === 'http' || (!command && url)) {
    const norm = canonicalHttpUrl(url);
    return { key: 'mcp:http:' + norm, pin: '' };
  }
  const unwrapped = unwrapShellCommand(command, args);
  const bin = normalizeBinaryName(unwrapped.command);
  const list = unwrapped.args;

  if (['npx', 'pnpx', 'bunx'].includes(bin)) {
    let spec = '';
    for (let i = 0; i < list.length; i++) {
      const a = list[i];
      if (a === '-p' || a === '--package') { spec = list[++i] || ''; break; }
      if (a.startsWith('--package=')) { spec = a.slice('--package='.length); break; }
      if (a === '--') { spec = list[i + 1] || ''; break; }
      if (a.startsWith('-')) continue;
      spec = a;
      break;
    }
    const { pkg, pin } = parsePackageSpec(spec);
    if (pkg) return { key: `mcp:stdio:${bin}:${pkg.toLowerCase()}`, pin };
  }

  if (bin === 'uvx') {
    let spec = '';
    const valueFlags = new Set(['--with', '--python', '-p', '--index-url', '--extra-index-url']);
    for (let i = 0; i < list.length; i++) {
      const a = list[i];
      if (a === '--from') { spec = list[++i] || ''; break; }
      if (a.startsWith('--from=')) { spec = a.slice('--from='.length); break; }
      if (valueFlags.has(a)) { i++; continue; }
      if (a.startsWith('-')) continue;
      spec = a;
      break;
    }
    const { pkg, pin } = parsePackageSpec(spec);
    if (pkg) return { key: `mcp:stdio:uvx:${normalizePypiName(pkg)}`, pin };
  }

  if (bin === 'docker') {
    const runIdx = list.indexOf('run');
    if (runIdx >= 0) {
      const valueFlags = new Set(['-e', '--env', '-v', '--volume', '-p', '--publish', '--name', '--network', '-w', '--workdir', '-u', '--user']);
      let img = '';
      for (let i = runIdx + 1; i < list.length; i++) {
        const a = list[i];
        if (valueFlags.has(a)) { i++; continue; }
        if (a.startsWith('-')) continue;
        img = a;
        break;
      }
      if (img) {
        const [repo, tag = ''] = img.split(':');
        return { key: `mcp:stdio:docker:${repo.toLowerCase()}`, pin: tag };
      }
    }
  }

  const firstArg = list.find(a => a && !a.startsWith('-')) || '';
  const argToken = firstArg
    ? (firstArg.includes('/') || firstArg.includes('\\') ? path.posix.basename(firstArg.replace(/\\/g, '/')) : firstArg)
    : String(name || '');
  return { key: `mcp:stdio:${bin || 'cmd'}:${redactStyleToStars(argToken).toLowerCase()}`, pin: '' };
}

function canonicalSkillIdentity(dirName, frontName) {
  const d = String(dirName || '').trim().toLowerCase();
  const n = String(frontName || '').trim().toLowerCase();
  return 'skill:' + d + (n && n !== d ? ':' + n : '');
}

function parseSkillFrontmatter(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(String(text || ''));
  if (!m) return {};
  const out = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line.trim());
    if (!kv) continue;
    let val = kv[2].trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    out[kv[1].toLowerCase()] = val;
  }
  return out;
}

function discoverSlots(home, tool) {
  const caps = capsOf(tool);
  const slots = ['default'];
  if (!caps.accounts.multiSlot) return slots;
  try {
    if (caps.accounts.homeEnv === 'profile-dir') {
      const root = path.join(home, '.agy-homes');
      if (fs.existsSync(root) && fs.lstatSync(root).isDirectory()) {
        for (const e of fs.readdirSync(root, { withFileTypes: true })) {
          if (e.isDirectory() && e.name !== 'default' && SLOT_RE.test(e.name)) slots.push(e.name);
        }
      }
    } else {
      const prefix = '.' + tool + '-';
      if (fs.existsSync(home) && fs.lstatSync(home).isDirectory()) {
        for (const e of fs.readdirSync(home, { withFileTypes: true })) {
          if (e.isDirectory() && e.name.startsWith(prefix)) {
            const name = e.name.slice(prefix.length);
            if (name && name !== 'default' && SLOT_RE.test(name)) slots.push(name);
          }
        }
      }
    }
  } catch { /* 无法列目录时仅返回 default */ }
  return ['default', ...slots.slice(1).sort()];
}

function accountHomeForPlatform(home, tool, slot, pLib) {
  const caps = capsOf(tool);
  if (caps.accounts.homeEnv === 'profile-dir') {
    return slot === 'default' ? home : pLib.join(home, '.agy-homes', slot);
  }
  return pLib.join(home, '.' + tool + (slot === 'default' ? '' : '-' + slot));
}

function configFilePath(home, tool, slot = 'default', forWrite = false, hostPlatform = process.platform) {
  const t = capsOf(tool).tools;
  if (!t) throw fault(400, '不支持这个执行者：' + tool);
  if (!SLOT_RE.test(slot)) throw fault(400, '账号名无效');
  const pLib = pathLibFor(hostPlatform, home);
  const relParts = Array.isArray(t.configFile) ? t.configFile : [t.configFile];
  if (slot === 'default' && t.defaultInHomeRoot) {
    const primary = pLib.join(home, ...relParts);
    if (!forWrite && pLib === path && !fs.existsSync(primary) && t.fallbackConfigSubdir) {
      const fallback = pLib.join(home, t.fallbackConfigSubdir, ...relParts);
      if (fs.existsSync(fallback)) return fallback;
    }
    return primary;
  }
  const base = pLib === path ? proto.accountHome(home, tool, slot) : accountHomeForPlatform(home, tool, slot, pLib);
  return pLib.join(base, ...relParts);
}

function skillsDirPath(home, tool, slot = 'default', hostPlatform = process.platform) {
  const t = capsOf(tool).tools;
  if (!t?.skills?.supported) return null;
  if (!SLOT_RE.test(slot)) throw fault(400, '账号名无效');
  const pLib = pathLibFor(hostPlatform, home);
  const base = pLib === path ? proto.accountHome(home, tool, slot) : accountHomeForPlatform(home, tool, slot, pLib);
  return pLib.join(base, t.skills.dir);
}

// ---------------------------------------------------------------- Windows 项目键归一 + JSON 局部保真替换

function normalizeProjectKey(p, hostPlatform = process.platform) {
  const s = String(p || '');
  const isWin = hostPlatform === 'win32' || /^[A-Za-z]:[\\/]/.test(s);
  if (isWin) {
    let norm = s.replace(/\//g, '\\').replace(/\\+$/, '');
    if (/^[A-Za-z]:$/.test(norm)) norm += '\\';
    return norm.toLowerCase();
  }
  const norm = s.replace(/\/+$/, '');
  return norm || '/';
}

function resolveProjectKey(projectsObj, targetProject, hostPlatform = process.platform) {
  if (!projectsObj || typeof projectsObj !== 'object' || Array.isArray(projectsObj)) return targetProject;
  if (Object.hasOwn(projectsObj, targetProject)) return targetProject;
  const want = normalizeProjectKey(targetProject, hostPlatform);
  for (const k of Object.keys(projectsObj)) {
    if (normalizeProjectKey(k, hostPlatform) === want) return k;
  }
  return targetProject;
}

function detectJsonStyle(raw) {
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const trailingNewline = raw.endsWith('\n');
  const m = /^[ \t]+(?=")/m.exec(raw);
  const indent = m ? m[0] : '  ';
  return { indent, eol, trailingNewline };
}

function formatJsonWithStyle(doc, style) {
  let out = JSON.stringify(doc, null, style.indent);
  if (style.eol === '\r\n') out = out.replace(/\n/g, '\r\n');
  if (style.trailingNewline) out += style.eol;
  return out;
}

function indentFragment(obj, style, baseIndent) {
  const json = JSON.stringify(obj, null, style.indent);
  const lines = json.split('\n');
  if (lines.length === 1) return json;
  return lines.map((l, idx) => (idx === 0 ? l : baseIndent + l)).join(style.eol);
}

function lineIndentAt(raw, pos) {
  let i = pos - 1;
  while (i >= 0 && raw[i] !== '\n' && raw[i] !== '\r') i--;
  const lineStart = i + 1;
  let j = lineStart;
  while (j < pos && (raw[j] === ' ' || raw[j] === '\t')) j++;
  return raw.slice(lineStart, j);
}

// 零依赖 RFC 8259 JSON 节点跨度解析器（仅用于局部替换，保持其他键逐字节不变）
function scanJsonNode(raw, pos) {
  const skipWs = (i) => {
    while (i < raw.length && (raw[i] === ' ' || raw[i] === '\t' || raw[i] === '\n' || raw[i] === '\r')) i++;
    return i;
  };
  const scanString = (i) => {
    const start = i;
    i++; // "
    while (i < raw.length) {
      const c = raw[i++];
      if (c === '\\') { i++; continue; }
      if (c === '"') return { type: 'string', start, end: i, value: JSON.parse(raw.slice(start, i)) };
    }
    throw new Error('JSON 字符串未闭合');
  };
  const scanValue = (i) => {
    i = skipWs(i);
    if (i >= raw.length) throw new Error('JSON 意外结束');
    const c = raw[i];
    if (c === '"') return scanString(i);
    if (c === '{') {
      const start = i++;
      const members = [];
      i = skipWs(i);
      if (raw[i] === '}') return { type: 'object', start, end: i + 1, members };
      for (;;) {
        i = skipWs(i);
        const keyNode = scanString(i);
        i = skipWs(keyNode.end);
        if (raw[i] !== ':') throw new Error('JSON 对象缺少冒号');
        const valNode = scanValue(i + 1);
        members.push({ key: keyNode.value, keyStart: keyNode.start, keyEnd: keyNode.end, value: valNode });
        i = skipWs(valNode.end);
        if (raw[i] === ',') { i++; continue; }
        if (raw[i] === '}') return { type: 'object', start, end: i + 1, members };
        throw new Error('JSON 对象缺少逗号或右花括号');
      }
    }
    if (c === '[') {
      const start = i++;
      i = skipWs(i);
      if (raw[i] === ']') return { type: 'array', start, end: i + 1 };
      for (;;) {
        const el = scanValue(i);
        i = skipWs(el.end);
        if (raw[i] === ',') { i++; continue; }
        if (raw[i] === ']') return { type: 'array', start, end: i + 1 };
        throw new Error('JSON 数组缺少逗号或右括号');
      }
    }
    const start = i;
    while (i < raw.length && !/[\s,\]\}]/.test(raw[i])) i++;
    return { type: 'primitive', start, end: i };
  };
  return scanValue(pos);
}

function insertMemberIntoObject(raw, objNode, key, valueObj, style) {
  const outerIndent = lineIndentAt(raw, objNode.start);
  const memberIndent = outerIndent + style.indent;
  const formattedVal = indentFragment(valueObj, style, memberIndent);
  if (objNode.members.length === 0) {
    const inner = `${style.eol}${memberIndent}${JSON.stringify(key)}: ${formattedVal}${style.eol}${outerIndent}`;
    return raw.slice(0, objNode.start + 1) + inner + raw.slice(objNode.end - 1);
  }
  const last = objNode.members[objNode.members.length - 1];
  const lastIndent = lineIndentAt(raw, last.keyStart);
  const useIndent = lastIndent || memberIndent;
  const valStr = indentFragment(valueObj, style, useIndent);
  const insertion = `,${style.eol}${useIndent}${JSON.stringify(key)}: ${valStr}`;
  return raw.slice(0, last.value.end) + insertion + raw.slice(last.value.end);
}

function patchJsonKeyPath(raw, style, keyPath, nextObj) {
  if (!raw || !raw.trim()) {
    const doc = {};
    let cur = doc;
    for (let i = 0; i < keyPath.length - 1; i++) {
      cur[keyPath[i]] = {};
      cur = cur[keyPath[i]];
    }
    cur[keyPath[keyPath.length - 1]] = nextObj;
    return formatJsonWithStyle(doc, style);
  }
  const root = scanJsonNode(raw, 0);
  if (root.type !== 'object') throw fault(400, UNREADABLE_MSG);

  let node = root;
  for (let i = 0; i < keyPath.length; i++) {
    const seg = keyPath[i];
    const member = node.members.find(m => m.key === seg);
    if (!member) {
      // 从当前缺失层级向下构造嵌套对象，只插入到 node 末尾，其余字节完全不变
      let nested = nextObj;
      for (let j = keyPath.length - 1; j > i; j--) {
        nested = { [keyPath[j]]: nested };
      }
      return insertMemberIntoObject(raw, node, seg, nested, style);
    }
    if (i === keyPath.length - 1) {
      if (nextObj && typeof nextObj === 'object' && !Array.isArray(nextObj) && member.value.type !== 'object')
        throw fault(400, UNREADABLE_MSG);
      const baseIndent = lineIndentAt(raw, member.keyStart);
      const replacement = indentFragment(nextObj, style, baseIndent);
      return raw.slice(0, member.value.start) + replacement + raw.slice(member.value.end);
    }
    // 正在被编辑或格式未知的 projects、mcpServers 等段落不能当作空对象整段覆盖。
    if (member.value.type !== 'object') throw fault(400, UNREADABLE_MSG);
    node = member.value;
  }
  return raw;
}

function readJsonStrict(file) {
  if (!fs.existsSync(file)) return { exists: false, raw: '', doc: {}, style: { indent: '  ', eol: '\n', trailingNewline: true } };
  const raw = fs.readFileSync(file, 'utf8');
  // 反重力首次运行会先建一个 0 字节的 mcp_config.json；空文件里没有可丢的配置，按空对象处理。
  if (!raw.trim()) return { exists: true, raw, doc: {}, style: { indent: '  ', eol: '\n', trailingNewline: raw.endsWith('\n') } };
  let doc;
  try {
    doc = JSON.parse(raw);
  } catch (e) {
    // JSON.parse 的报错会带出出错位置前后二十来个字符的原文（可能正好是密钥），只留位置
    const at = /position (\d+)/.exec(String(e?.message || ''));
    throw fault(400, UNREADABLE_MSG, { parseError: true, detail: at ? `JSON 格式有误（第 ${raw.slice(0, Number(at[1])).split('\n').length} 行附近）` : 'JSON 格式有误' });
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    throw fault(400, UNREADABLE_MSG, { parseError: true, detail: '根节点不是 JSON 对象' });
  }
  return { exists: true, raw, doc, style: detectJsonStyle(raw) };
}

function readTomlStrict(file, serversKey) {
  if (!fs.existsSync(file)) return { exists: false, raw: '', servers: {} };
  const raw = fs.readFileSync(file, 'utf8');
  try {
    const parsed = toml.parseMcpServers(raw, serversKey);
    return { exists: true, raw, servers: parsed.servers };
  } catch (e) {
    throw fault(400, UNREADABLE_MSG, { parseError: true, detail: sanitizeError(e.message) });
  }
}

function extractEntryFromRaw(tool, name, rawEntry, { scope, file, slot, project, readonly }) {
  if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) return null;
  const meta = (rawEntry._vpsc && typeof rawEntry._vpsc === 'object' ? rawEntry._vpsc : null)
    || (rawEntry.meta && typeof rawEntry.meta === 'object' ? rawEntry.meta : null);
  const url = typeof rawEntry.url === 'string' && rawEntry.url.trim()
    ? rawEntry.url.trim()
    : (typeof rawEntry.serverUrl === 'string' && rawEntry.serverUrl.trim() ? rawEntry.serverUrl.trim() : '');
  const command = typeof rawEntry.command === 'string' ? rawEntry.command.trim() : '';
  const args = Array.isArray(rawEntry.args) ? rawEntry.args.map(x => String(x)) : [];
  const rawType = typeof rawEntry.type === 'string' ? rawEntry.type.toLowerCase() : '';
  const transport = (url && !command) || ['http', 'sse', 'streamable-http', 'streamable_http'].includes(rawType) ? 'http' : 'stdio';
  if (transport === 'stdio' && !command) return null;
  if (transport === 'http' && !url) return null;

  const envObj = rawEntry.env && typeof rawEntry.env === 'object' && !Array.isArray(rawEntry.env) ? rawEntry.env : {};
  const envKeys = Object.keys(envObj).sort();
  // 先用原始值算稳定身份 key（去查询串与 userinfo），再脱敏返回字段
  const ident = canonicalMcpIdentity({ transport, command, args, url, name });
  const origin = meta?.origin === 'vpsc' ? 'vpsc' : 'manual';
  const trust = meta?.trust || (origin === 'vpsc' ? 'registry' : 'local');
  const pin = meta?.pin || ident.pin || '';

  return {
    key: redactStyleToStars(ident.key),
    kind: 'mcp',
    name,
    transport,
    command: transport === 'stdio' ? redactStyleToStars(command) : '',
    args: transport === 'stdio' ? sanitizeArgsForPublic(args) : [],
    url: transport === 'http' ? sanitizeUrlForPublic(url) : '',
    envKeys,
    envCount: envKeys.length,
    source: {
      tool,
      scope,
      file,
      ...(slot && { slot }),
      ...(project && { project }),
      ...(readonly && { readonly: true }),
    },
    pin,
    origin,
    trust,
    ...(meta?.repo && { repo: String(meta.repo) }),
    // 原生停用：反重力 disabled: true，Codex enabled = false
    ...((rawEntry.disabled === true || rawEntry.enabled === false) && { disabled: true }),
  };
}

// ---------------------------------------------------------------- Skill 目录哈希（带 mtime + size 缓存）

function collectSkillStatSig(dir) {
  const parts = [];
  function walk(cur, prefix) {
    const entries = fs.readdirSync(cur, { withFileTypes: true })
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      if (e.name === SKILL_META_FILE) continue;
      const rel = prefix ? prefix + '/' + e.name : e.name;
      const full = path.join(cur, e.name);
      if (e.isDirectory()) {
        parts.push('D:' + rel);
        walk(full, rel);
      } else if (e.isFile()) {
        const st = fs.statSync(full);
        parts.push(`F:${rel}:${st.size}:${st.mtimeMs}`);
      }
    }
  }
  walk(dir, '');
  return parts.join('\n');
}

function hashDirectory(dir) {
  const sig = collectSkillStatSig(dir);
  const hit = skillHashCache.get(dir);
  if (hit && hit.sig === sig) {
    skillHashCache.delete(dir);
    skillHashCache.set(dir, hit);
    return hit.hash;
  }
  const h = crypto.createHash('sha256');
  function walk(cur, prefix) {
    const entries = fs.readdirSync(cur, { withFileTypes: true })
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      if (e.name === SKILL_META_FILE) continue;
      const rel = prefix ? prefix + '/' + e.name : e.name;
      const full = path.join(cur, e.name);
      if (e.isDirectory()) {
        h.update('D:' + rel + '\0');
        walk(full, rel);
      } else if (e.isFile()) {
        h.update('F:' + rel + '\0');
        h.update(fs.readFileSync(full));
        h.update('\0');
      }
    }
  }
  walk(dir, '');
  const hash = h.digest('hex');
  if (skillHashCache.has(dir)) skillHashCache.delete(dir);
  skillHashCache.set(dir, { sig, hash });
  while (skillHashCache.size > SKILL_HASH_CACHE_LIMIT) {
    const oldest = skillHashCache.keys().next().value;
    skillHashCache.delete(oldest);
  }
  return hash;
}

function copyDirRecursive(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    if (e.name === SKILL_META_FILE) continue;
    const s = path.join(src, e.name);
    const d = path.join(dst, e.name);
    if (e.isDirectory()) copyDirRecursive(s, d);
    else if (e.isFile()) fs.copyFileSync(s, d);
  }
}

function scanSkillsForSlot(home, tool, slot) {
  const dir = skillsDirPath(home, tool, slot);
  if (!dir || !fs.existsSync(dir)) return [];
  const t = capsOf(tool).tools;
  const ignore = new Set(t.skills?.ignoreNames || []);
  const out = [];
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    if (!e.isDirectory() || ignore.has(e.name) || e.name.startsWith('.')) continue;
    const skillDir = path.join(dir, e.name);
    const mdFile = path.join(skillDir, 'SKILL.md');
    if (!fs.existsSync(mdFile)) continue;
    let front = {};
    try { front = parseSkillFrontmatter(fs.readFileSync(mdFile, 'utf8')); } catch { /* 读不到 frontmatter 按目录名 */ }
    let meta = null;
    const metaPath = path.join(skillDir, SKILL_META_FILE);
    if (fs.existsSync(metaPath)) {
      try { meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')); } catch { /* 忽略损坏元数据 */ }
    }
    const key = canonicalSkillIdentity(e.name, front.name || '');
    const hash = hashDirectory(skillDir);
    out.push({
      key,
      kind: 'skill',
      name: front.name || e.name,
      dirName: e.name,
      transport: null,
      command: '',
      args: [],
      url: '',
      envKeys: [],
      envCount: 0,
      source: { tool, scope: 'user', file: mdFile, slot },
      ...(typeof meta?.subdir === 'string' && isSafeSubdir(meta.subdir) && { subdir: meta.subdir }),
      pin: meta?.commit ? String(meta.commit).slice(0, 12) : '',
      commit: meta?.commit ? String(meta.commit) : '',
      repo: meta?.repo ? String(meta.repo) : '',
      origin: meta?.origin === 'vpsc' ? 'vpsc' : 'manual',
      trust: meta?.trust || (meta?.origin === 'vpsc' ? 'registry' : 'local'),
      hash,
    });
  }
  return out;
}

function scanSlotConfig(home, tool, slot, options = {}) {
  const t = capsOf(tool).tools;
  const file = configFilePath(home, tool, slot, false);
  const items = [];
  if (t.format === 'toml') {
    const parsed = readTomlStrict(file, t.serversKey);
    for (const [name, entry] of Object.entries(parsed.servers)) {
      const item = extractEntryFromRaw(tool, name, entry, { scope: 'user', file, slot });
      if (item) items.push(item);
    }
    return items;
  }

  const parsed = readJsonStrict(file);
  const servers = parsed.doc[t.serversKey];
  if (servers && typeof servers === 'object' && !Array.isArray(servers)) {
    for (const [name, entry] of Object.entries(servers)) {
      const item = extractEntryFromRaw(tool, name, entry, { scope: 'user', file, slot });
      if (item) items.push(item);
    }
  }
  if (t.projectScope?.kind === 'json-projects') {
    const projectsObj = parsed.doc[t.projectScope.projectsKey];
    if (projectsObj && typeof projectsObj === 'object' && !Array.isArray(projectsObj)) {
      for (const [projPath, projCfg] of Object.entries(projectsObj)) {
        const projServers = projCfg && typeof projCfg === 'object' ? projCfg[t.projectScope.serversKey] : null;
        if (!projServers || typeof projServers !== 'object' || Array.isArray(projServers)) continue;
        for (const [name, entry] of Object.entries(projServers)) {
          const item = extractEntryFromRaw(tool, name, entry, { scope: 'project', file, slot, project: projPath });
          if (item) items.push(item);
        }
      }
    }
    if (slot === 'default' && t.projectScope.repoFile && Array.isArray(options.projects)) {
      for (const projPath of options.projects) {
        if (typeof projPath !== 'string' || !projPath) continue;
        const repoMcp = path.join(projPath, t.projectScope.repoFile);
        if (!fs.existsSync(repoMcp)) continue;
        try {
          const repoParsed = readJsonStrict(repoMcp);
          const repoServers = repoParsed.doc[t.projectScope.serversKey];
          if (repoServers && typeof repoServers === 'object' && !Array.isArray(repoServers)) {
            // 仓库 .mcp.json 的条目由 Claude 自己的项目配置 disabledMcpjsonServers 停用
            const projCfg = projectsObj?.[resolveProjectKey(projectsObj, projPath)];
            const off = new Set(Array.isArray(projCfg?.disabledMcpjsonServers) ? projCfg.disabledMcpjsonServers : []);
            for (const [name, entry] of Object.entries(repoServers)) {
              const item = extractEntryFromRaw(tool, name, entry, { scope: 'project', file: repoMcp, slot, project: projPath, readonly: true });
              if (item && off.has(name)) item.disabled = true;
              if (item) items.push(item);
            }
          }
        } catch { /* 仓库内 .mcp.json 读不了不影响用户主配置 */ }
      }
    }
  }
  if (t.accountConnectorsKey && parsed.doc[t.accountConnectorsKey]) {
    const rawConn = parsed.doc[t.accountConnectorsKey];
    const connNames = Array.isArray(rawConn)
      ? rawConn.filter(x => typeof x === 'string' && x.trim())
      : (rawConn && typeof rawConn === 'object' ? Object.keys(rawConn).filter(k => rawConn[k]) : ['claude-ai-connectors']);
    for (const cname of connNames) {
      items.push({
        key: 'claude-only:' + cname.toLowerCase(),
        kind: 'mcp',
        name: cname === 'claude-ai-connectors' ? 'claude.ai 账号连接器' : cname,
        transport: 'http',
        command: '',
        args: [],
        url: '',
        envKeys: [],
        envCount: 0,
        source: { tool, scope: 'user', file, slot },
        pin: '',
        origin: 'manual',
        trust: 'official',
        claudeOnly: true,
      });
    }
  }
  return items;
}

function scan(home = os.homedir(), accounts, options = {}) {
  const tools = toolIds();
  const resolvedAccounts = {};
  const items = [];
  const errors = {};

  for (const tool of tools) {
    const slots = Array.isArray(accounts?.[tool]) && accounts[tool].length
      ? accounts[tool].filter(s => typeof s === 'string' && SLOT_RE.test(s))
      : discoverSlots(home, tool);
    resolvedAccounts[tool] = slots.length ? slots : ['default'];

    let toolErr = '';
    for (const slot of resolvedAccounts[tool]) {
      try {
        items.push(...scanSlotConfig(home, tool, slot, options));
      } catch (e) {
        const reason = e.detail ? `${e.message}（${e.detail}）` : (e.message || '解析失败');
        toolErr = '读不了：' + scrubSecrets(reason);
      }
      items.push(...scanSkillsForSlot(home, tool, slot));
      items.push(...scanPluginsForSlot(home, tool, slot));
    }
    if (toolErr) errors[tool] = toolErr;
  }

  // 回环替你停用的（挪进备份区的配置段 / Skill 目录）单独列：不进 items，装卸同步不会碰到它们
  return { items, off: require('./tools-switch.js').list(home), accounts: resolvedAccounts, errors };
}

function pluginSettingsPath(home, tool, slot, hostPlatform = process.platform) {
  const pl = capsOf(tool).tools?.plugins;
  if (!pl) return null;
  if (!SLOT_RE.test(slot)) throw fault(400, '账号名无效');
  const pLib = pathLibFor(hostPlatform, home);
  const base = pLib === path ? proto.accountHome(home, tool, slot) : accountHomeForPlatform(home, tool, slot, pLib);
  return pLib.join(base, pl.file);
}

// Claude 插件：settings.json 的 enabledPlugins 里列了的就是装了的，值 false 是停用
function scanPluginsForSlot(home, tool, slot) {
  const file = pluginSettingsPath(home, tool, slot);
  if (!file || !fs.existsSync(file)) return [];
  let doc;
  try { doc = readJsonStrict(file).doc; } catch { return []; }
  const map = doc[capsOf(tool).tools.plugins.key];
  if (!map || typeof map !== 'object' || Array.isArray(map)) return [];
  return Object.entries(map).filter(([id, v]) => typeof v === 'boolean' && PLUGIN_ID_RE.test(id)).map(([id, v]) => ({
    key: 'plugin:' + id.toLowerCase(),
    kind: 'plugin',
    name: id,
    transport: null,
    command: '',
    args: [],
    url: '',
    envKeys: [],
    envCount: 0,
    source: { tool, scope: 'user', file, slot },
    pin: '',
    origin: 'manual',
    trust: 'local',
    ...(v === false && { disabled: true }),
  }));
}

function matrix(scans, checkResults = {}) {
  const list = Array.isArray(scans) ? scans : [scans];
  const tools = toolIds();
  const errors = {};
  const allItems = [];
  for (const s of list) {
    if (!s) continue;
    Object.assign(errors, s.errors || {});
    if (Array.isArray(s.items)) allItems.push(...s.items);
    if (Array.isArray(s.off)) allItems.push(...s.off.map(it => ({ ...it, disabled: true, switchedOff: true })));
  }

  const byKey = new Map();
  for (const item of allItems) {
    let group = byKey.get(item.key);
    if (!group) {
      group = {
        key: item.key,
        kind: item.kind,
        name: item.name,
        dirName: item.dirName || '',
        transport: item.transport,
        command: item.command || '',
        args: item.args || [],
        url: item.url || '',
        envKeys: [...(item.envKeys || [])],
        envCount: item.envCount || (item.envKeys || []).length,
        origin: item.origin || 'manual',
        trust: item.trust || 'local',
        pin: item.pin || '',
        claudeOnly: Boolean(item.claudeOnly),
        byTool: new Map(),
        sources: [],
      };
      byKey.set(item.key, group);
    }
    if (item.origin === 'vpsc') group.origin = 'vpsc';
    if (item.trust && item.trust !== 'local') group.trust = item.trust;
    if (!group.pin && item.pin) group.pin = item.pin;
    if (item.envKeys?.length) {
      group.envKeys = [...new Set([...group.envKeys, ...item.envKeys])].sort();
      group.envCount = group.envKeys.length;
    }
    group.sources.push(item.source);
    const arr = group.byTool.get(item.source.tool) || [];
    arr.push(item);
    group.byTool.set(item.source.tool, arr);
  }

  const rows = [];
  for (const group of byKey.values()) {
    const versions = {};
    const cells = {};
    for (const tool of tools) {
      const t = capsOf(tool).tools;
      const owned = group.byTool.get(tool) || [];
      if (owned.length) {
        const pins = [...new Set(owned.map(x => x.pin).filter(Boolean))];
        if (pins.length) versions[tool] = pins[0];
      }
      if (errors[tool]) {
        cells[tool] = { status: 'error', why: errors[tool] };
        continue;
      }
      if (group.claudeOnly) {
        cells[tool] = owned.length
          ? { status: 'claudeOnly', why: 'claude.ai 账号连接器（登录账号时自动带上，无法同步到其他家）', slots: [...new Set(owned.map(x => x.source.slot || 'default'))] }
          : { status: 'claudeOnly', why: 'claude.ai 账号连接器凭据在 Anthropic 服务器上，无法同步' };
        continue;
      }
      if (group.kind === 'plugin' && !t.plugins) {
        cells[tool] = { status: 'na', why: '只有 Claude Code 有插件' };
        continue;
      }
      // 单条开关：这家的每一份都停了 → off；停了一部分号 → have 带 offSlots
      const slotsOf = (list) => [...new Set(list.map(x => x.source.slot || 'default'))];
      const offOwned = owned.filter(x => x.disabled);
      if (owned.length && offOwned.length === owned.length) {
        cells[tool] = {
          status: 'off',
          why: offOwned.some(x => x.switchedOff) ? '已停用：配置挪进了回环的备份区，开回来原样放回' : '已停用（这家自己的开关）',
          slots: slotsOf(owned),
          pin: owned.find(x => x.pin)?.pin || '',
          origin: owned.some(x => x.origin === 'vpsc') ? 'vpsc' : 'manual',
        };
        continue;
      }
      const offSlots = offOwned.length ? { offSlots: slotsOf(offOwned) } : {};
      if (group.kind === 'plugin') {
        cells[tool] = owned.length
          ? { status: 'have', why: '', slots: slotsOf(owned), pin: '', origin: 'manual', ...offSlots }
          : { status: 'na', why: '插件要在 Claude Code 里用 /plugin 装' };
        continue;
      }
      if (group.kind === 'skill') {
        if (!t.skills?.supported) {
          cells[tool] = { status: 'na', why: t.skills?.naWhy || '不支持 Skills' };
          continue;
        }
        if (owned.length) {
          const hashes = [...new Set(owned.map(x => x.hash).filter(Boolean))];
          cells[tool] = {
            status: 'have',
            why: '',
            slots: [...new Set(owned.map(x => x.source.slot || 'default'))],
            pin: owned.find(x => x.pin)?.pin || '',
            origin: owned.some(x => x.origin === 'vpsc') ? 'vpsc' : 'manual',
            hash: hashes[0] || '',
            ...offSlots,
          };
        } else {
          cells[tool] = { status: 'can', why: '可同步 Skill 目录' };
        }
        continue;
      }

      if (!t.transports.includes(group.transport)) {
        cells[tool] = { status: 'na', why: t.httpUnsupportedWhy || '这家不支持此传输类型' };
        continue;
      }
      if (owned.length) {
        const chk = checkResults[`${tool}:${group.key}`] || checkResults[group.key] || null;
        const isLogin = chk?.status === 'login';
        cells[tool] = {
          status: isLogin ? 'login' : 'have',
          why: isLogin ? (chk.why || t.loginHint || '需要先在该工具中完成登录') : '',
          slots: [...new Set(owned.map(x => x.source.slot || 'default'))],
          pin: owned.find(x => x.pin)?.pin || '',
          origin: owned.some(x => x.origin === 'vpsc') ? 'vpsc' : 'manual',
          scopes: [...new Set(owned.map(x => x.source.scope))],
          ...(chk && { check: chk }),
          ...offSlots,
        };
      } else {
        cells[tool] = { status: 'can', why: '可同步' };
      }
    }

    if (group.kind === 'skill') {
      const hashes = new Set(Object.values(cells).filter(c => c.status === 'have' && c.hash).map(c => c.hash));
      if (hashes.size > 1) {
        for (const c of Object.values(cells)) {
          if (c.status === 'have') c.conflict = true;
        }
      }
    }

    rows.push({
      key: group.key,
      kind: group.kind,
      name: group.name,
      ...(group.dirName && { dirName: group.dirName }),
      transport: group.transport,
      command: group.command,
      args: group.args,
      url: group.url,
      envKeys: group.envKeys,
      envCount: group.envCount,
      origin: group.origin,
      trust: group.trust,
      pin: group.pin,
      versions,
      cells,
      sources: group.sources,
    });
  }

  return rows;
}

// ---------------------------------------------------------------- §2 写入器（局部保真 + 备份 + 写后整条核对 + 回滚）

function backupFile(file) {
  if (!fs.existsSync(file)) return null;
  const raw = fs.readFileSync(file, 'utf8');
  const dir = path.dirname(file);
  const base = path.basename(file);
  const prefix = base + '.vpsc-bak-';
  const stamp = `${bjt.stamp(Date.now())}-${String(++backupSeq).padStart(4, '0')}`;
  const bak = path.join(dir, prefix + stamp + '-' + process.pid);
  if (!writeText(bak, raw)) throw fault(500, '备份配置文件失败');
  try {
    const all = fs.readdirSync(dir)
      .filter(n => n.startsWith(prefix))
      .sort()
      .reverse();
    for (const old of all.slice(BACKUP_KEEP)) {
      fs.rmSync(path.join(dir, old), { force: true });
    }
  } catch { /* 清理旧备份失败不阻断写入 */ }
  return { bak, raw };
}

function buildTargetServerObject(tool, spec, env, meta) {
  const t = capsOf(tool).tools;
  const transport = spec.transport || (spec.url && !spec.command ? 'http' : 'stdio');
  if (!t.transports.includes(transport)) {
    throw fault(400, t.httpUnsupportedWhy || '这家不支持此传输类型', { statusCode: 'na' });
  }
  const cleanMeta = {
    origin: 'vpsc',
    ...(meta?.trust && { trust: meta.trust }),
    ...(meta?.pin && { pin: meta.pin }),
    ...(meta?.repo && { repo: meta.repo }),
  };

  if (t.format === 'toml') {
    if (transport === 'http') {
      const f = t.httpFields;
      const entry = { [f.url]: String(spec.url || '') };
      if (spec.headers && Object.keys(spec.headers).length) entry[f.headers] = spec.headers;
      return { entry, meta: cleanMeta };
    }
    const f = t.stdioFields;
    const entry = {
      [f.command]: String(spec.command || ''),
      [f.args]: Array.isArray(spec.args) ? spec.args.map(String) : [],
    };
    if (env && Object.keys(env).length) entry[f.env] = env;
    return { entry, meta: cleanMeta };
  }

  if (transport === 'http') {
    const f = t.httpFields;
    const obj = {};
    if (f.type) obj.type = f.type;
    obj[f.url] = String(spec.url || '');
    if (spec.headers && Object.keys(spec.headers).length) obj[f.headers] = { ...spec.headers };
    obj._vpsc = cleanMeta;
    return { entry: obj, meta: cleanMeta };
  }
  const f = t.stdioFields;
  const obj = {};
  if (f.type) obj.type = f.type;
  obj[f.command] = String(spec.command || '');
  obj[f.args] = Array.isArray(spec.args) ? spec.args.map(String) : [];
  if (env && Object.keys(env).length) obj[f.env] = { ...env };
  if (f.extra) Object.assign(obj, f.extra);
  obj._vpsc = cleanMeta;
  return { entry: obj, meta: cleanMeta };
}

function readRawServerEntry(home, tool, slot, serverName, projectPath, hostPlatform = process.platform) {
  const t = capsOf(tool).tools;
  const file = configFilePath(home, tool, slot, false);
  if (!fs.existsSync(file)) return null;
  if (t.format === 'toml') {
    const parsed = readTomlStrict(file, t.serversKey);
    return parsed.servers[serverName] || null;
  }
  const parsed = readJsonStrict(file);
  if (projectPath && t.projectScope?.kind === 'json-projects') {
    const projectsObj = parsed.doc[t.projectScope.projectsKey];
    const resolvedKey = resolveProjectKey(projectsObj, projectPath, hostPlatform);
    return projectsObj?.[resolvedKey]?.[t.projectScope.serversKey]?.[serverName] || null;
  }
  return parsed.doc[t.serversKey]?.[serverName] || null;
}

// 用桥接页同一把锁保护读取、局部替换和核验。保留文件的缩进、换行和非目标段落。
function editToolConfig(file, edit) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  return editConfig(file, publish => {
    function write(text) {
      if (text === undefined) return publish(null); // 没有旧文件，核验失败时撤销首次创建
      publish(tmp => {
        if (!writeText(tmp, text)) throw fault(500, '写配置失败');
      });
    }
    return edit(write);
  });
}

// 恢复只从本机备份取原段，保留用户在停用后对其他段落的编辑。
function restoreRaw(home, r, hostPlatform) {
  const { tool, slot, name, project, backup } = r, t = capsOf(tool).tools;
  const file = configFilePath(home, tool, slot, true);
  return editToolConfig(file, write => {
    if (readRawServerEntry(home, tool, slot, name, project, hostPlatform)) throw fault(409, '目标已有同名配置');
    let text;
    if (t.format === 'toml') {
      const { meta, ...entry } = backup;
      text = toml.setMcpServer(readTomlStrict(file, t.serversKey).raw, name, entry, meta, t.serversKey);
    } else {
      const cur = readJsonStrict(file), keys = serversKeyPath(t, cur.doc, project, hostPlatform);
      const servers = keys.reduce((v, k) => v?.[k], cur.doc);
      text = patchJsonKeyPath(cur.raw, cur.style, keys, { ...servers, [name]: backup });
      JSON.parse(text);
    }
    writeChecked(file, write, text, () => verifyWrittenEntry(readRawServerEntry(home, tool, slot, name, project, hostPlatform), backup));
  });
}

// ---------------------------------------------------------------- 单条开关的配置写入（tools-switch.js 调）
function writeChecked(file, write, text, verify) {
  const old = backupFile(file);
  write(text);
  try { verify(); }
  catch (e) {
    write(old?.raw);
    throw fault(500, e.message || '写后核对失败');
  }
}

function serversKeyPath(t, doc, project, hostPlatform) {
  return project
    ? [t.projectScope.projectsKey, resolveProjectKey(doc[t.projectScope.projectsKey] || {}, project, hostPlatform), t.projectScope.serversKey]
    : [t.serversKey];
}

// 摘掉一条（手装的也摘：停用前调用方已把原段存进备份区）
function takeRawEntry(home, tool, slot, name, project, hostPlatform = process.platform) {
  const t = capsOf(tool).tools;
  const file = configFilePath(home, tool, slot, true);
  return editToolConfig(file, write => {
    let text;
    if (t.format === 'toml') {
      text = toml.deleteMcpServer(readTomlStrict(file, t.serversKey).raw, name, t.serversKey);
    } else {
      const cur = readJsonStrict(file);
      const keys = serversKeyPath(t, cur.doc, project, hostPlatform);
      const servers = keys.reduce((v, k) => v?.[k], cur.doc);
      if (!servers || typeof servers !== 'object' || !Object.hasOwn(servers, name)) throw fault(404, '配置里没有这一条');
      const next = { ...servers };
      delete next[name];
      text = patchJsonKeyPath(cur.raw, cur.style, keys, next);
      JSON.parse(text);
    }
    writeChecked(file, write, text, () => {
      if (readRawServerEntry(home, tool, slot, name, project, hostPlatform)) throw new Error('摘除后配置里还有这一条');
    });
  });
}

function fileContentHash(file) {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(file, 'utf8')).digest('hex');
  } catch {
    return '';
  }
}

// 原生开关（Codex enabled = false / 反重力 disabled: true），只动这一个字段；支持按读取时 contentHash 乐观并发核对
function setServerEnabled(home, tool, slot, name, enabled, hostPlatform = process.platform, opts = {}) {
  const t = capsOf(tool).tools, off = t?.nativeOff;
  if (!off) throw fault(400, '这家没有原生开关');
  const file = configFilePath(home, tool, slot, true);
  return editToolConfig(file, write => {
    const rawFile = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    if (opts && opts.contentHash !== undefined) {
      const actualHash = crypto.createHash('sha256').update(rawFile).digest('hex');
      if (actualHash !== opts.contentHash) {
        throw fault(409, '配置文件已被修改，请刷新后重试');
      }
    }
    const before = readRawServerEntry(home, tool, slot, name, undefined, hostPlatform);
    if (!before) throw fault(404, '配置里没有这一条');
    let text;
    if (t.format === 'toml') {
      text = toml.setServerFlag(readTomlStrict(file, t.serversKey).raw, name, off.key, enabled, t.serversKey);
    } else {
      const cur = readJsonStrict(file);
      text = patchJsonKeyPath(cur.raw, cur.style, [t.serversKey, name], { ...cur.doc[t.serversKey][name], [off.key]: enabled ? !off.value : off.value });
      JSON.parse(text);
    }
    writeChecked(file, write, text, () => {
      const after = readRawServerEntry(home, tool, slot, name, undefined, hostPlatform);
      verifyWrittenEntry(after, before);
      if ((after[off.key] === off.value) === enabled) throw new Error('写入后开关状态不符');
    });
  });
}

// 仓库 .mcp.json 里的条目：Claude 项目配置的 disabledMcpjsonServers / enabledMcpjsonServers
function setRepoMcpEnabled(home, tool, slot, project, name, enabled, hostPlatform = process.platform) {
  const t = capsOf(tool).tools, ps = t?.projectScope;
  if (ps?.kind !== 'json-projects' || !ps.repoFile) throw fault(400, '这家没有仓库级 MCP');
  const file = configFilePath(home, tool, slot, true);
  return editToolConfig(file, write => {
    let cur = readJsonStrict(file);
    const projects = cur.doc[ps.projectsKey];
    const pk = resolveProjectKey(projects, project, hostPlatform);
    if (!projects?.[pk] || typeof projects[pk] !== 'object') throw fault(409, '这个项目还没在 Claude Code 里打开过：先在项目里开一次 Claude Code 再来开关');
    const list = (k) => (Array.isArray(projects[pk][k]) ? projects[pk][k].filter(x => typeof x === 'string' && x !== name) : []);
    const dis = list('disabledMcpjsonServers'), en = list('enabledMcpjsonServers');
    let text = patchJsonKeyPath(cur.raw, cur.style, [ps.projectsKey, pk, 'disabledMcpjsonServers'], enabled ? dis : [...dis, name]);
    if (enabled || Array.isArray(projects[pk].enabledMcpjsonServers)) {
      text = patchJsonKeyPath(text, cur.style, [ps.projectsKey, pk, 'enabledMcpjsonServers'], enabled ? [...en, name] : en);
    }
    JSON.parse(text);
    writeChecked(file, write, text, () => {
      cur = readJsonStrict(file);
      const p = cur.doc[ps.projectsKey]?.[pk];
      if ((Array.isArray(p?.disabledMcpjsonServers) && p.disabledMcpjsonServers.includes(name)) === enabled) throw new Error('写入后开关状态不符');
    });
  });
}

// Claude 插件：settings.json 的 enabledPlugins["名字@市场"]
function setPluginEnabled(home, tool, slot, id, enabled, hostPlatform = process.platform) {
  const file = pluginSettingsPath(home, tool, slot, hostPlatform);
  if (!file) throw fault(400, '这家没有插件');
  return editToolConfig(file, write => {
    const key = capsOf(tool).tools.plugins.key;
    const cur = readJsonStrict(file);
    const map = cur.doc[key];
    if (!map || typeof map !== 'object' || Array.isArray(map) || typeof map[id] !== 'boolean') throw fault(404, '没装这个插件');
    const text = patchJsonKeyPath(cur.raw, cur.style, [key, id], enabled);
    JSON.parse(text);
    writeChecked(file, write, text, () => {
      if (readJsonStrict(file).doc[key]?.[id] !== enabled) throw new Error('写入后开关状态不符');
    });
  });
}

function normalizeRawServerForCompare(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const url = typeof raw.url === 'string' && raw.url.trim()
    ? raw.url.trim()
    : (typeof raw.serverUrl === 'string' && raw.serverUrl.trim() ? raw.serverUrl.trim() : '');
  const command = typeof raw.command === 'string' ? raw.command.trim() : '';
  const args = Array.isArray(raw.args) ? raw.args.map(String) : [];
  const transport = (url && !command) ? 'http' : 'stdio';
  const envObj = raw.env && typeof raw.env === 'object' && !Array.isArray(raw.env) ? raw.env : {};
  const headersObj = raw.headers || raw.http_headers || {};
  const sortObj = (o) => Object.fromEntries(Object.keys(o).sort().map(k => [k, String(o[k])]));
  return {
    transport,
    command: transport === 'stdio' ? command : '',
    args: transport === 'stdio' ? args : [],
    url: transport === 'http' ? url : '',
    env: sortObj(envObj),
    headers: sortObj(headersObj),
  };
}

function isSameServerContent(existingRaw, builtEntry) {
  const a = normalizeRawServerForCompare(existingRaw);
  const b = normalizeRawServerForCompare(builtEntry);
  if (!a || !b) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

function verifyWrittenEntry(afterRaw, expectedEntry) {
  if (!afterRaw || typeof afterRaw !== 'object') throw new Error('写入后未在配置中读到目标条目');
  const got = normalizeRawServerForCompare(afterRaw);
  const want = normalizeRawServerForCompare(expectedEntry);
  if (!got || !want) throw new Error('写入后条目结构无效');
  if (got.transport !== want.transport) throw new Error('写入后传输类型不符');
  if (want.transport === 'stdio') {
    if (got.command !== want.command) throw new Error('写入后启动命令不符');
    if (JSON.stringify(got.args) !== JSON.stringify(want.args)) throw new Error('写入后启动参数不符');
  } else {
    if (got.url !== want.url) throw new Error('写入后远程地址不符');
  }
  const gotEnvKeys = Object.keys(got.env).sort();
  const wantEnvKeys = Object.keys(want.env).sort();
  if (JSON.stringify(gotEnvKeys) !== JSON.stringify(wantEnvKeys)) {
    throw new Error('写入后环境变量名不符');
  }
}

function writeToolSingleSlot(tool, write, { home = os.homedir(), slot = 'default', action = 'install', name, spec, project, env, meta, overwrite = false, hostPlatform = process.platform, verifyHook }) {
  const t = capsOf(tool).tools;
  if (!t) throw fault(400, '不支持这个执行者：' + tool);
  const serverName = String(name || spec?.name || '').trim();
  if (!NAME_RE.test(serverName)) throw fault(400, '服务名称无效');

  if (project && !t.projectScope) {
    throw fault(400, t.projectScopeWhy || '这家只能全局配置，不支持项目级');
  }

  // 升级沿用原条目的密钥：请求没带 env / headers 时，从这台机器上的旧条目里读（值不出这台机器）。
  // 不沿用的话，升完版本密钥就没了，插件起不来。
  if (action === 'upgrade') {
    const old = normalizeRawServerForCompare(readRawServerEntry(home, tool, slot, serverName, project, hostPlatform));
    if (old) {
      if (!(env && Object.keys(env).length) && Object.keys(old.env).length) env = old.env;
      if (spec && !(spec.headers && Object.keys(spec.headers).length) && Object.keys(old.headers).length) spec = { ...spec, headers: old.headers };
    }
  }
  const secretValues = [
    ...Object.values(env || {}),
    ...Object.values(spec?.headers || {}),
  ].filter(v => typeof v === 'string' && v.length > 0);

  const file = configFilePath(home, tool, slot, true);
  // 1. 先严格读取并解析现有配置；读不懂一律拒写！
  const beforeItems = scanSlotConfig(home, tool, slot);
  const beforeScope = project ? 'project' : 'user';
  const normProj = project ? normalizeProjectKey(project, hostPlatform) : '';
  const sameScopeMatch = (it) => it.source.scope === beforeScope
    && (!project || normalizeProjectKey(it.source.project, hostPlatform) === normProj)
    && !it.source.readonly;
  const beforeSameScope = new Map(beforeItems.filter(sameScopeMatch).map(it => [it.name, it]));

  // 2. remove 保护：只删带 vpsc 来源标记的条目，手装的不碰
  if (action === 'remove') {
    const existing = beforeSameScope.get(serverName);
    if (!existing) return { ok: true, skipped: true, reason: '未安装', file, slot };
    if (existing.origin !== 'vpsc') {
      throw fault(403, '手装条目不通过这里移除，请手工修改配置文件');
    }
  }

  // 3. 构造新文本（含同名手装冲突检查与局部保真替换）
  let nextText = '';
  let expectedEntry = null;
  let expectedKey = '';

  if (action !== 'remove') {
    const built = buildTargetServerObject(tool, spec, env, meta);
    expectedEntry = built.entry;
    expectedKey = canonicalMcpIdentity({
      transport: spec.transport || (spec.url && !spec.command ? 'http' : 'stdio'),
      command: spec.command,
      args: spec.args,
      url: spec.url,
      name: serverName,
    }).key;

    // 批注 12：同名已有条目保护（内容相同则跳过且不改来源标记；内容不同不带 overwrite 报 conflict 且不写文件）
    const existingItem = beforeSameScope.get(serverName);
    if (existingItem) {
      const existingRaw = readRawServerEntry(home, tool, slot, serverName, project, hostPlatform);
      if (isSameServerContent(existingRaw, built.entry)) {
        return { ok: true, skipped: true, alreadySame: true, file, slot };
      }
      const allowUpgradeManaged = action === 'upgrade' && existingItem.origin === 'vpsc';
      if (overwrite !== true && !allowUpgradeManaged) {
        return {
          ok: false,
          conflict: true,
          status: 'conflict',
          slot,
          file,
          why: '目标已有同名条目且内容不同，未覆盖（如需覆盖请传 overwrite: true）',
        };
      }
    }

    if (t.format === 'toml') {
      const cur = readTomlStrict(file, t.serversKey);
      nextText = toml.setMcpServer(cur.raw, serverName, built.entry, built.meta, t.serversKey);
    } else {
      const cur = readJsonStrict(file);
      const doc = cur.doc;
      if (project && t.projectScope?.kind === 'json-projects') {
        const pk = t.projectScope.projectsKey;
        const sk = t.projectScope.serversKey;
        const projectsObj = doc[pk] && typeof doc[pk] === 'object' && !Array.isArray(doc[pk]) ? doc[pk] : {};
        const projKey = resolveProjectKey(projectsObj, project, hostPlatform);
        const existingServers = projectsObj[projKey]?.[sk] && typeof projectsObj[projKey][sk] === 'object' && !Array.isArray(projectsObj[projKey][sk])
          ? { ...projectsObj[projKey][sk] }
          : {};
        existingServers[serverName] = built.entry;
        nextText = patchJsonKeyPath(cur.raw, cur.style, [pk, projKey, sk], existingServers);
      } else {
        const existingServers = doc[t.serversKey] && typeof doc[t.serversKey] === 'object' && !Array.isArray(doc[t.serversKey])
          ? { ...doc[t.serversKey] }
          : {};
        existingServers[serverName] = built.entry;
        nextText = patchJsonKeyPath(cur.raw, cur.style, [t.serversKey], existingServers);
      }
      // 核对局部替换后的文本是严格合法 JSON
      JSON.parse(nextText);
    }
  } else {
    if (t.format === 'toml') {
      const cur = readTomlStrict(file, t.serversKey);
      nextText = toml.deleteMcpServer(cur.raw, serverName, t.serversKey);
    } else {
      const cur = readJsonStrict(file);
      const doc = cur.doc;
      if (project && t.projectScope?.kind === 'json-projects') {
        const pk = t.projectScope.projectsKey;
        const sk = t.projectScope.serversKey;
        const projectsObj = doc[pk] && typeof doc[pk] === 'object' && !Array.isArray(doc[pk]) ? doc[pk] : {};
        const projKey = resolveProjectKey(projectsObj, project, hostPlatform);
        const existingServers = projectsObj[projKey]?.[sk] && typeof projectsObj[projKey][sk] === 'object' && !Array.isArray(projectsObj[projKey][sk])
          ? { ...projectsObj[projKey][sk] }
          : {};
        delete existingServers[serverName];
        nextText = patchJsonKeyPath(cur.raw, cur.style, [pk, projKey, sk], existingServers);
      } else {
        const existingServers = doc[t.serversKey] && typeof doc[t.serversKey] === 'object' && !Array.isArray(doc[t.serversKey])
          ? { ...doc[t.serversKey] }
          : {};
        delete existingServers[serverName];
        nextText = patchJsonKeyPath(cur.raw, cur.style, [t.serversKey], existingServers);
      }
      JSON.parse(nextText);
    }
  }

  // 4–5. 写前备份，原子写入
  const backup = backupFile(file);
  write(nextText);

  // 6. 写后整条核对，不对则用备份还原并报错
  try {
    const afterItems = scanSlotConfig(home, tool, slot);
    const afterSameScope = new Map(afterItems.filter(sameScopeMatch).map(it => [it.name, it]));

    if (action === 'remove') {
      if (afterSameScope.has(serverName)) throw new Error('目标条目未被移除');
    } else {
      const found = afterSameScope.get(serverName);
      if (!found) throw new Error('写入后未在配置中读到目标条目');
      if (expectedKey && found.key !== redactStyleToStars(expectedKey)) throw new Error('写入后条目身份不符');
      const afterRaw = readRawServerEntry(home, tool, slot, serverName, project, hostPlatform);
      verifyWrittenEntry(afterRaw, expectedEntry);
    }
    // 核对其他原有条目未丢失、未变动
    for (const [otherName, otherItem] of beforeSameScope.entries()) {
      if (otherName === serverName) continue;
      const afterOther = afterSameScope.get(otherName);
      if (!afterOther || afterOther.key !== otherItem.key || afterOther.command !== otherItem.command ||
          JSON.stringify(afterOther.args) !== JSON.stringify(otherItem.args) || afterOther.url !== otherItem.url ||
          JSON.stringify(afterOther.envKeys) !== JSON.stringify(otherItem.envKeys)) {
        throw new Error('其他已有条目发生变化：' + otherName);
      }
    }
    if (typeof verifyHook === 'function') {
      verifyHook({ file, tool, slot, action, name: serverName, beforeItems, afterItems });
    }
    if (action === 'remove') require('./tools-quarantine.js').forget(home,{kind:'mcp',tool,slot,project,name:serverName});
    if (meta?.catalogId && action !== 'remove') {
      const receipt = require('./tools-quarantine.js');
      const raw = readRawServerEntry(home,tool,slot,serverName,project,hostPlatform);
      receipt.record(home,{id:meta.catalogId,key:expectedKey,kind:'mcp',tool,slot,name:serverName,project,pin:meta.pin,contentHash:receipt.digest(raw)});
    }
    return { ok: true, file, slot, backup: backup?.bak || null };
  } catch (verifyErr) {
    write(backup?.raw);
    throw fault(500, '写入后核对失败，已用备份还原：' + scrubSecrets(verifyErr.message, secretValues));
  }
}

function writeTool(tool, opts = {}) {
  const home = opts.home || os.homedir();
  const slots = Array.isArray(opts.accounts) && opts.accounts.length
    ? opts.accounts
    : discoverSlots(home, tool);
  const results = [];
  const appliedSlots = [];
  const skippedSlots = [];
  const conflicts = [];
  const errors = [];

  for (const slot of slots) {
    try {
      const file = configFilePath(home, tool, slot, true);
      const r = editToolConfig(file, write => writeToolSingleSlot(tool, write, { ...opts, home, slot }));
      results.push(r);
      if (r.conflict) {
        conflicts.push({ tool, slot, status: 'conflict', why: r.why });
      } else if (r.skipped) {
        skippedSlots.push({ slot, why: r.alreadySame ? '已有相同配置' : (r.reason || '已跳过') });
      } else {
        appliedSlots.push(slot);
      }
    } catch (e) {
      if (!opts.collectErrors) throw e;
      errors.push({ tool, slot, error: e.message, code: e.status || 400 });
    }
  }
  return {
    ok: errors.length === 0 && conflicts.length === 0,
    tool,
    results,
    appliedSlots,
    skippedSlots,
    conflicts,
    errors,
  };
}

function writeClaude(opts) { return writeTool('claude', opts); }
function writeCodex(opts) { return writeTool('codex', opts); }
function writeAgy(opts) { return writeTool('agy', opts); }

// ---------------------------------------------------------------- §4 Skills 安全路径 + 二进制安全写入

function safeSkillDir(destRoot, dirName) {
  if (!isSafeSkillDirName(dirName)) throw fault(400, 'Skill 目录名无效');
  fs.mkdirSync(destRoot, { recursive: true });
  const realRoot = fs.realpathSync(destRoot);
  const destDir = path.join(realRoot, dirName);
  if (fs.existsSync(destDir)) {
    const st = fs.lstatSync(destDir);
    if (st.isSymbolicLink()) throw fault(400, 'Skill 目录不能是符号链接');
    const realDest = fs.realpathSync(destDir);
    if (!realDest.startsWith(realRoot + path.sep)) throw fault(400, 'Skill 目录路径越界');
    return realDest;
  }
  const resolved = path.resolve(destDir);
  if (!resolved.startsWith(realRoot + path.sep)) throw fault(400, 'Skill 目录路径越界');
  return resolved;
}

function writeBinaryAtomic(filePath, buf) {
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, buf, { mode: 0o600 }); // guard:ok 写入独占临时文件后再原子改名落盘二进制 Skill
    platform.rename(tmp, filePath);
    return true;
  } catch {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    return false;
  }
}

function replaceDirAtomic(destRoot, destDir, populateFn) {
  fs.mkdirSync(destRoot, { recursive: true });
  const tag = `${process.pid}.${++backupSeq}.${crypto.randomBytes(4).toString('hex')}`;
  const stageDir = path.join(destRoot, `.vpsc-stage-${tag}`);
  const oldBackup = path.join(destRoot, `.vpsc-old-${tag}`);
  fs.mkdirSync(stageDir, { recursive: true });
  try {
    populateFn(stageDir);
    const hadOld = fs.existsSync(destDir);
    if (hadOld) platform.rename(destDir, oldBackup);
    try {
      platform.rename(stageDir, destDir);
    } catch (e) {
      if (hadOld) {
        try { platform.rename(oldBackup, destDir); } catch { /* 回滚失败时保留旧备份 */ }
      }
      throw e;
    }
    if (hadOld) {
      try { fs.rmSync(oldBackup, { recursive: true, force: true }); } catch { /* 清理旧备份失败不影响新版本 */ }
    }
  } catch (e) {
    try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch { /* 清理暂存目录 */ }
    throw e;
  }
}

function syncSkill({ home = os.homedir(), fromTool, toTool, dirName, accounts, catalogId, overwrite = false }) {
  const targetCaps = capsOf(toTool).tools;
  if (!targetCaps?.skills?.supported) {
    return { ok: false, status: 'na', why: targetCaps?.skills?.naWhy || '不支持 Skills' };
  }
  if (!isSafeSkillDirName(dirName)) throw fault(400, 'Skill 目录名无效');
  const fromSlots = discoverSlots(home, fromTool);
  let srcDir = '';
  for (const s of fromSlots) {
    const srcRoot = skillsDirPath(home, fromTool, s);
    if (!srcRoot || !fs.existsSync(srcRoot)) continue;
    const cand = path.join(srcRoot, dirName);
    if (fs.existsSync(path.join(cand, 'SKILL.md'))) { srcDir = cand; break; }
  }
  if (!srcDir) throw fault(404, '找不到源 Skill 目录');

  const srcHash = hashDirectory(srcDir);
  let srcMeta = {};
  const srcMetaPath = path.join(srcDir, SKILL_META_FILE);
  if (fs.existsSync(srcMetaPath)) {
    try { srcMeta = JSON.parse(fs.readFileSync(srcMetaPath, 'utf8')); } catch { /* 忽略损坏元数据 */ }
  }

  const targetSlots = Array.isArray(accounts) && accounts.length ? accounts : discoverSlots(home, toTool);
  const applied = [];
  const conflicts = [];
  for (const slot of targetSlots) {
    const destRoot = skillsDirPath(home, toTool, slot);
    const destDir = safeSkillDir(destRoot, dirName);
    if (fs.existsSync(destDir)) {
      const destHash = hashDirectory(destDir);
      if (destHash === srcHash) {
        applied.push({ slot, alreadySame: true });
        continue;
      }
      if (!overwrite) {
        conflicts.push({ slot, destDir, why: '目标已有同名 Skill 且内容不同，请确认是否覆盖' });
        continue;
      }
    }
    replaceDirAtomic(destRoot, destDir, (stageDir) => {
      copyDirRecursive(srcDir, stageDir);
      if (hashDirectory(stageDir) !== srcHash) throw fault(500, '同步后 Skill 内容校验不一致');
      if (!writeJson(path.join(stageDir, SKILL_META_FILE), {
        origin: 'vpsc',
        trust: srcMeta.trust || 'local',
        ...(srcMeta.repo && { repo: srcMeta.repo }),
        ...(srcMeta.commit && { commit: srcMeta.commit }),
        ...(srcMeta.subdir && { subdir: srcMeta.subdir }),
        syncedFrom: fromTool,
      }, 2)) throw fault(500, '写入 Skill 元数据失败');
    });
    skillHashCache.delete(destDir);
    if (catalogId && srcMeta.commit) {
      const receipt = require('./tools-quarantine.js');
      const item = scanSkillsForSlot(home,toTool,slot).find(it => it.dirName === dirName);
      receipt.record(home,{id:catalogId,key:item.key,pin:srcMeta.commit,repo:srcMeta.repo,subdir:srcMeta.subdir || '',kind:'skill',tool:toTool,slot,name:dirName,contentHash:receipt.digest(item.hash)});
    }
    applied.push({ slot, copied: true });
  }
  if (conflicts.length) {
    return { ok: false, status: 'conflict', why: conflicts[0].why, conflicts, applied };
  }
  return { ok: true, status: 'ok', applied };
}

function installSkillFiles({ home = os.homedir(), toTool, dirName, files, accounts, meta = {}, overwrite = false }) {
  const targetCaps = capsOf(toTool).tools;
  if (!targetCaps?.skills?.supported) {
    return { ok: false, status: 'na', why: targetCaps?.skills?.naWhy || '不支持 Skills' };
  }
  if (!isSafeSkillDirName(dirName)) throw fault(400, 'Skill 目录名无效');
  validateSkillFilesList(files);

  const targetSlots = Array.isArray(accounts) && accounts.length ? accounts : discoverSlots(home, toTool);
  const applied = [];
  const conflicts = [];
  for (const slot of targetSlots) {
    const destRoot = skillsDirPath(home, toTool, slot);
    const destDir = safeSkillDir(destRoot, dirName);
    if (fs.existsSync(destDir) && !overwrite) {
      let existingOrigin = 'manual';
      try { existingOrigin = JSON.parse(fs.readFileSync(path.join(destDir, SKILL_META_FILE), 'utf8')).origin; } catch { /* 手装 */ }
      if (existingOrigin !== 'vpsc') {
        conflicts.push({ slot, why: '目标已有手装同名 Skill，未覆盖' });
        continue;
      }
    }
    replaceDirAtomic(destRoot, destDir, (stageDir) => {
      const realStageDir = fs.realpathSync(stageDir);
      for (const f of files) {
        const norm = String(f.path || '').replace(/\\/g, '/').replace(/^\/+/, '');
        const outPath = path.join(realStageDir, ...norm.split('/'));
        const resolvedOut = path.resolve(outPath);
        if (!resolvedOut.startsWith(realStageDir + path.sep)) throw fault(400, 'Skill 文件路径越界');
        fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
        const realParent = fs.realpathSync(path.dirname(resolvedOut));
        if (realParent !== realStageDir && !realParent.startsWith(realStageDir + path.sep)) {
          throw fault(400, 'Skill 文件路径越界');
        }
        const buf = skillFileBuffer(f);
        if (!writeBinaryAtomic(resolvedOut, buf)) throw fault(500, '写入 Skill 文件失败');
      }
      if (!writeJson(path.join(realStageDir, SKILL_META_FILE), {
        origin: 'vpsc',
        trust: meta.trust || 'community',
        ...(meta.repo && { repo: meta.repo }),
        ...(meta.commit && { commit: meta.commit }),
        ...(meta.subdir && { subdir: meta.subdir }),
      }, 2)) throw fault(500, '写入 Skill 元数据失败');
    });
    const realDestDir = fs.realpathSync(destDir);
    skillHashCache.delete(destDir);
    skillHashCache.delete(realDestDir);
    if (meta.catalogId) {
      const receipt=require('./tools-quarantine.js');
      const item=scanSkillsForSlot(home,toTool,slot).find(it=>it.dirName===dirName);
      receipt.record(home,{id:meta.catalogId,key:item.key,pin:meta.commit,repo:meta.repo,subdir:meta.subdir || '',kind:'skill',tool:toTool,slot,name:dirName,contentHash:receipt.digest(item.hash)});
    }
    applied.push({ slot, installed: true });
  }
  if (conflicts.length) return { ok: false, status: 'conflict', why: conflicts[0].why, conflicts, applied };
  return { ok: true, status: 'ok', applied };
}

function removeSkill({ home = os.homedir(), tool, dirName, accounts }) {
  const targetCaps = capsOf(tool).tools;
  if (!targetCaps?.skills?.supported) return { ok: true, skipped: true };
  if (!isSafeSkillDirName(dirName)) throw fault(400, 'Skill 目录名无效');
  const slots = Array.isArray(accounts) && accounts.length ? accounts : discoverSlots(home, tool);
  const removed = [];
  for (const slot of slots) {
    const destRoot = skillsDirPath(home, tool, slot);
    if (!destRoot || !fs.existsSync(destRoot)) continue;
    const destDir = safeSkillDir(destRoot, dirName);
    if (!fs.existsSync(destDir)) continue;
    let meta = null;
    try { meta = JSON.parse(fs.readFileSync(path.join(destDir, SKILL_META_FILE), 'utf8')); } catch { /* 手装 */ }
    if (meta?.origin !== 'vpsc') throw fault(403, '手装 Skill 不通过这里移除');
    fs.rmSync(destDir, { recursive: true, force: true });
    skillHashCache.delete(destDir);
    require('./tools-quarantine.js').forget(home,{kind:'skill',tool,slot,name:dirName});
    removed.push(slot);
  }
  return { ok: true, removed };
}

// ---------------------------------------------------------------- §3 检查：Windows resolveSpawn + 内存封顶最小 MCP 客户端

function minimalSpawnEnv(entryEnv, hostPlatform = process.platform, sourceEnv = process.env) {
  const env = {};
  const keepKeys = hostPlatform === 'win32'
    ? ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'COMSPEC', 'ComSpec', 'PATHEXT', 'TEMP', 'TMP', 'USERPROFILE', 'HOME']
    : ['PATH', 'HOME', 'TMPDIR', 'TEMP', 'TMP', 'LANG', 'LC_ALL'];
  for (const k of keepKeys) {
    if (sourceEnv[k] !== undefined) env[k] = sourceEnv[k];
  }
  if (!env.PATH && !env.Path) {
    env.PATH = hostPlatform === 'win32'
      ? path.win32.join(sourceEnv.SystemRoot || sourceEnv.SYSTEMROOT || 'C:\\Windows', 'System32')
      : '/usr/local/bin:/usr/bin:/bin';
  }
  if (entryEnv && typeof entryEnv === 'object') {
    for (const [k, v] of Object.entries(entryEnv)) {
      if (v !== undefined && v !== null) env[k] = String(v);
    }
  }
  return env;
}

function quoteWinCmdArg(token) {
  const s = String(token);
  if (WIN_CMD_UNSAFE_RE.test(s)) {
    throw fault(400, 'Windows 批处理参数含不安全字符，已拒绝执行');
  }
  // 结尾的反斜杠要翻倍，不然收尾的引号会被当成转义，这个参数就和后一个粘在一起
  if (!s.length || /[\s\t]/.test(s)) return `"${s.replace(/\\+$/, (m) => m + m)}"`;
  return s;
}

// 批注 8：Windows 上解析 PATH + PATHEXT；.cmd / .bat 通过 cmd.exe /d /s /c 且拒绝危险字符，绝不用 shell: true
function resolveSpawn(command, args = [], hostPlatform = process.platform, env = process.env, { fsMod = fs, hostEnv = env } = {}) {
  const cmd = String(command || '').trim();
  const argList = Array.isArray(args) ? args.map(String) : [];
  if (!cmd) throw fault(400, '缺少启动命令');
  if (hostPlatform !== 'win32') {
    return { command: cmd, args: argList, windowsVerbatimArguments: false };
  }

  const pLib = pathLibFor('win32', cmd);
  const pathVal = String(env.PATH || env.Path || '');
  const pathExtRaw = String(env.PATHEXT || '.COM;.EXE;.BAT;.CMD');
  const exts = pathExtRaw.split(';').map(e => e.trim()).filter(Boolean);
  const isFile = (p) => {
    try { return fsMod.statSync(p).isFile(); } catch { return false; }
  };

  let resolved = '';
  const hasDirSep = cmd.includes('\\') || cmd.includes('/');
  const hasExt = /\.[A-Za-z0-9]+$/.test(cmd);

  if (hasDirSep) {
    if (isFile(cmd)) {
      resolved = cmd;
    } else if (!hasExt) {
      for (const ext of exts) {
        const cand = cmd + ext;
        if (isFile(cand)) { resolved = cand; break; }
        const candLower = cmd + ext.toLowerCase();
        if (candLower !== cand && isFile(candLower)) { resolved = candLower; break; }
      }
    }
  } else {
    const dirs = pathVal.split(';').map(d => d.trim().replace(/^"|"$/g, '')).filter(Boolean);
    for (const dir of dirs) {
      const dirLib = pathLibFor('win32', dir);
      if (hasExt) {
        const cand = dirLib.join(dir, cmd);
        if (isFile(cand)) { resolved = cand; break; }
      } else {
        for (const ext of exts) {
          const cand = dirLib.join(dir, cmd + ext);
          if (isFile(cand)) { resolved = cand; break; }
          const candLower = dirLib.join(dir, cmd + ext.toLowerCase());
          if (candLower !== cand && isFile(candLower)) { resolved = candLower; break; }
        }
        if (resolved) break;
      }
    }
  }

  const target = resolved || cmd;
  if (/\.(?:cmd|bat)$/i.test(target)) {
    // 用哪个 cmd.exe 只听这台机器自己的环境，条目自带的 env 改不了
    const cmdExe = hostEnv.ComSpec || hostEnv.COMSPEC || path.win32.join(hostEnv.SystemRoot || hostEnv.SYSTEMROOT || 'C:\\Windows', 'System32', 'cmd.exe');
    const quotedParts = [quoteWinCmdArg(target), ...argList.map(quoteWinCmdArg)];
    return {
      command: cmdExe,
      args: ['/d', '/s', '/c', '"' + quotedParts.join(' ') + '"'],
      windowsVerbatimArguments: true,
    };
  }

  return { command: target, args: argList, windowsVerbatimArguments: false };
}

// 批注 2：增量 JSON-RPC 解析器（记住扫描位置，不重扫整个缓冲）
function createRpcParser(maxBytes = MAX_STDIO_STDOUT_BYTES) {
  let buf = Buffer.alloc(0);
  let scanOffset = 0;
  let mode = 'line'; // 'line' | 'headers' | 'body'
  let expectedLen = 0;

  return function push(chunk) {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    if (buf.length + data.length > maxBytes) {
      throw Object.assign(new Error('输出太多'), { tooLarge: true });
    }
    buf = buf.length ? Buffer.concat([buf, data]) : data;
    const messages = [];

    for (;;) {
      if (mode === 'body') {
        if (buf.length < expectedLen) break;
        const bodyStr = buf.subarray(0, expectedLen).toString('utf8');
        buf = buf.subarray(expectedLen);
        scanOffset = 0;
        mode = 'line';
        expectedLen = 0;
        try { messages.push(JSON.parse(bodyStr)); } catch { /* 跳过非 JSON */ }
        continue;
      }

      const nl = buf.indexOf(0x0a, scanOffset);
      if (nl < 0) {
        scanOffset = buf.length;
        break;
      }
      const line = buf.subarray(0, nl).toString('utf8').replace(/\r$/, '');
      buf = buf.subarray(nl + 1);
      scanOffset = 0;

      if (mode === 'headers') {
        if (line === '') {
          if (expectedLen > maxBytes) throw Object.assign(new Error('输出太多'), { tooLarge: true });
          mode = expectedLen > 0 ? 'body' : 'line';
        } else {
          const m = /^Content-Length:\s*(\d+)/i.exec(line);
          if (m) expectedLen = Number(m[1]);
        }
        continue;
      }

      const trimmed = line.trim();
      if (!trimmed) continue;
      const cl = /^Content-Length:\s*(\d+)/i.exec(trimmed);
      if (cl) {
        expectedLen = Number(cl[1]);
        if (expectedLen > maxBytes) throw Object.assign(new Error('输出太多'), { tooLarge: true });
        mode = 'headers';
        continue;
      }
      try { messages.push(JSON.parse(trimmed)); } catch { /* 跳过非 JSON 日志行 */ }
    }
    return messages;
  };
}

async function checkStdioServer(entry, {
  timeoutMs = DEFAULT_CHECK_TIMEOUT_MS,
  hostPlatform = process.platform,
  killTree,
  spawnFn = spawn,
  signal,
  secretValues = [],
} = {}) {
  const checkedAt = Date.now();
  const cmd = String(entry.command || '').trim();
  const args = Array.isArray(entry.args) ? entry.args.map(String) : [];
  if (!cmd) return { ok: false, status: 'error', error: '缺少启动命令', checkedAt };

  const argUrlSecrets = args.flatMap(a => /[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(a) ? extractUrlSecrets(a) : []);
  const allSecrets = [...secretValues, ...Object.values(entry.env || {}).map(String), ...extractUrlSecrets(entry.url), ...argUrlSecrets].filter(Boolean);
  const env = minimalSpawnEnv(entry.env, hostPlatform);
  const plat = platformImpl(hostPlatform);
  const effectiveKillTree = killTree || plat.killTree;

  let resolved;
  try {
    resolved = resolveSpawn(cmd, args, hostPlatform, env, { hostEnv: minimalSpawnEnv(null, hostPlatform) });
  } catch (e) {
    return {
      ok: false,
      status: 'error',
      error: scrubSecrets(e.message || '启动命令无效', allSecrets).slice(0, 300),
      checkedAt,
    };
  }

  return new Promise(resolve => {
    let finishing = false;
    let exited = false;
    let timedOut = false;
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stderrTail = '';
    let child;
    let timer;
    const exitResolvers = [];
    const parseChunk = createRpcParser(MAX_STDIO_STDOUT_BYTES);

    const markExited = () => {
      if (exited) return;
      exited = true;
      while (exitResolvers.length) exitResolvers.shift()();
    };

    const waitExit = (maxWaitMs = 2000) => {
      if (exited || !child?.pid) return Promise.resolve();
      return new Promise(done => {
        const t = setTimeout(done, maxWaitMs);
        exitResolvers.push(() => { clearTimeout(t); done(); });
      });
    };

    const killProc = () => {
      if (!child?.pid) return;
      try { effectiveKillTree(child.pid); } catch { /* 退回直接杀 */ }
      try { child.kill('SIGKILL'); } catch { /* 进程已退出 */ }
    };

    const onAbort = () => {
      finish({ ok: false, status: 'error', error: '检查已取消', checkedAt });
    };

    const finish = async (result) => {
      if (finishing) return;
      finishing = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      try { child?.stdin?.destroy(); } catch { /* ignore */ }
      try { child?.stdout?.destroy(); } catch { /* ignore */ }
      try { child?.stderr?.destroy(); } catch { /* ignore */ }
      killProc();
      // 等到子进程（及 POSIX 进程组内全部子孙）真正退出再回包
      if (!exited && child?.pid) {
        const retry = setTimeout(killProc, 150);
        await waitExit(2000);
        clearTimeout(retry);
      }
      if (plat.processGroup && child?.pid && typeof plat.groupAlive === 'function') {
        const deadline = Date.now() + 1500;
        while (Date.now() < deadline && plat.groupAlive(child.pid)) {
          killProc();
          await new Promise(r => setTimeout(r, 20));
        }
      }
      resolve(result);
    };

    if (signal?.aborted) {
      return resolve({ ok: false, status: 'error', error: '检查已取消', checkedAt });
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    try {
      child = spawnFn(resolved.command, resolved.args, {
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        detached: plat.processGroup,
        ...(resolved.windowsVerbatimArguments && { windowsVerbatimArguments: true }),
      });
    } catch (e) {
      exited = true;
      return finish({
        ok: false,
        status: 'error',
        error: scrubSecrets(e.message || '无法启动 MCP 服务', allSecrets).slice(0, 300),
        checkedAt,
      });
    }

    child.once('exit', markExited);
    child.once('close', markExited);

    timer = setTimeout(() => {
      timedOut = true;
      finish({
        ok: false,
        status: 'error',
        timedOut: true,
        error: `检查超时（${Math.max(1, Math.round(timeoutMs / 1000))} 秒），已结束进程`,
        checkedAt,
      });
    }, timeoutMs);

    const sendMsg = (obj) => {
      if (finishing) return;
      try { child.stdin.write(JSON.stringify(obj) + '\n'); } catch { /* stdin 已关闭 */ }
    };

    child.stdin.on('error', () => { /* 忽略写入已关闭管道 */ });
    child.stderr.on('data', chunk => {
      if (finishing) return;
      const bufChunk = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      stderrBytes += bufChunk.length;
      if (stderrBytes > MAX_STDIO_STDERR_BYTES) {
        return finish({ ok: false, status: 'error', error: 'stderr 输出太多，已结束进程', checkedAt });
      }
      stderrTail = (stderrTail + bufChunk.toString('utf8')).slice(-2000);
    });

    child.stdout.on('data', chunk => {
      if (finishing) return;
      const bufChunk = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      stdoutBytes += bufChunk.length;
      if (stdoutBytes > MAX_STDIO_STDOUT_BYTES) {
        return finish({ ok: false, status: 'error', error: 'stdout 输出太多，已结束进程', checkedAt });
      }
      let messages;
      try {
        messages = parseChunk(bufChunk);
      } catch (e) {
        return finish({
          ok: false,
          status: 'error',
          error: e.tooLarge ? 'stdout 输出太多，已结束进程' : scrubSecrets(e.message, allSecrets).slice(0, 300),
          checkedAt,
        });
      }
      for (const msg of messages) {
        if (msg.id === 1) {
          if (msg.error) {
            return finish({
              ok: false,
              status: 'error',
              error: scrubSecrets(msg.error.message || 'initialize 失败', allSecrets).slice(0, 300),
              checkedAt,
            });
          }
          sendMsg({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });
          sendMsg({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
        } else if (msg.id === 2) {
          if (msg.error) {
            return finish({
              ok: false,
              status: 'error',
              error: scrubSecrets(msg.error.message || 'tools/list 失败', allSecrets).slice(0, 300),
              checkedAt,
            });
          }
          const tools = Array.isArray(msg.result?.tools)
            ? msg.result.tools.map(x => String(x?.name || '')).filter(Boolean).slice(0, 500)
            : [];
          return finish({
            ok: true,
            status: 'ok',
            tools,
            toolCount: tools.length,
            checkedAt,
          });
        }
      }
    });

    child.once('error', err => {
      markExited();
      finish({
        ok: false,
        status: 'error',
        error: scrubSecrets(err.message || '启动 MCP 服务出错', allSecrets).slice(0, 300),
        checkedAt,
      });
    });

    child.once('close', code => {
      markExited();
      if (finishing) return;
      const tail = scrubSecrets(stderrTail.trim(), allSecrets);
      finish({
        ok: false,
        status: 'error',
        timedOut,
        error: (tail || `服务提前退出（退出码 ${code ?? 1}）`).slice(0, 300),
        checkedAt,
      });
    });

    sendMsg({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'vpsc-tools-check', version: '1.0.0' },
      },
    });
  });
}

function parseHttpRpcBody(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return null;
  try { return JSON.parse(trimmed); } catch { /* 尝试 SSE data 行 */ }
  for (const line of trimmed.split(/\r?\n/)) {
    if (line.startsWith('data:')) {
      try { return JSON.parse(line.slice(5).trim()); } catch { /* 下一行 */ }
    }
  }
  return null;
}

async function readResponseTextLimited(res, maxBytes = MAX_HTTP_BODY_BYTES, controller) {
  if (res?.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);
        total += buf.length;
        if (total > maxBytes) {
          try { await reader.cancel(); } catch { /* ignore */ }
          try { controller?.abort(); } catch { /* ignore */ }
          throw Object.assign(new Error('响应输出太多（超过 256 KB）'), { tooLarge: true });
        }
        chunks.push(buf);
      }
      return Buffer.concat(chunks).toString('utf8');
    } finally {
      try { reader.releaseLock(); } catch { /* ignore */ }
    }
  }
  const text = await res.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw Object.assign(new Error('响应输出太多（超过 256 KB）'), { tooLarge: true });
  }
  return text;
}

async function checkHttpServer(entry, { tool, timeoutMs = DEFAULT_CHECK_TIMEOUT_MS, fetchFn = globalThis.fetch, signal, secretValues = [] } = {}) {
  const checkedAt = Date.now();
  const url = String(entry.url || '').trim();
  if (!url) return { ok: false, status: 'error', error: '缺少服务地址', checkedAt };
  const allSecrets = [...secretValues, ...Object.values(entry.headers || {}).map(String), ...extractUrlSecrets(url)].filter(Boolean);
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    ...(entry.headers && typeof entry.headers === 'object' ? entry.headers : {}),
  };

  const ac = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; ac.abort(); }, timeoutMs);
  const onParentAbort = () => ac.abort();
  if (signal) {
    if (signal.aborted) ac.abort();
    else signal.addEventListener('abort', onParentAbort, { once: true });
  }

  try {
    const initRes = await fetchFn(url, {
      method: 'POST',
      headers,
      redirect: 'manual',
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'vpsc-tools-check', version: '1.0.0' },
        },
      }),
      signal: ac.signal,
    });
    if ((initRes.status >= 300 && initRes.status < 400) || initRes.type === 'opaqueredirect') {
      try { await initRes.body?.cancel?.(); } catch { /* 取消响应体 */ }
      return { ok: false, status: 'error', httpStatus: initRes.status, error: '检测地址发生重定向，已拒绝跟随', checkedAt };
    }
    if (initRes.status === 401 || initRes.status === 403) {
      try { await initRes.body?.cancel?.(); } catch { /* ignore */ }
      const hint = (tool && capsOf(tool).tools?.loginHint) || '请在该工具中完成登录授权';
      return { ok: false, status: 'login', httpStatus: initRes.status, why: hint, checkedAt };
    }
    if (!initRes.ok) {
      let errText = '';
      try { errText = await readResponseTextLimited(initRes, MAX_HTTP_BODY_BYTES, ac); }
      catch (e) { if (e.tooLarge) errText = e.message; }
      return {
        ok: false,
        status: 'error',
        httpStatus: initRes.status,
        error: scrubSecrets(`HTTP ${initRes.status}：${errText.trim() || '初始化失败'}`, allSecrets).slice(0, 300),
        checkedAt,
      };
    }
    const initText = await readResponseTextLimited(initRes, MAX_HTTP_BODY_BYTES, ac);
    const initBody = parseHttpRpcBody(initText);
    if (initBody?.error) {
      return {
        ok: false,
        status: 'error',
        error: scrubSecrets(initBody.error.message || 'initialize 失败', allSecrets).slice(0, 300),
        checkedAt,
      };
    }

    const sid = initRes.headers?.get?.('mcp-session-id');
    const listHeaders = sid ? { ...headers, 'mcp-session-id': sid } : headers;
    const listRes = await fetchFn(url, {
      method: 'POST',
      headers: listHeaders,
      redirect: 'manual',
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      signal: ac.signal,
    });
    if ((listRes.status >= 300 && listRes.status < 400) || listRes.type === 'opaqueredirect') {
      try { await listRes.body?.cancel?.(); } catch { /* 取消响应体 */ }
      return { ok: false, status: 'error', httpStatus: listRes.status, error: '检测地址发生重定向，已拒绝跟随', checkedAt };
    }
    if (listRes.status === 401 || listRes.status === 403) {
      try { await listRes.body?.cancel?.(); } catch { /* ignore */ }
      const hint = (tool && capsOf(tool).tools?.loginHint) || '请在该工具中完成登录授权';
      return { ok: false, status: 'login', httpStatus: listRes.status, why: hint, checkedAt };
    }
    const listBody = listRes.ok ? parseHttpRpcBody(await readResponseTextLimited(listRes, MAX_HTTP_BODY_BYTES, ac)) : null;
    const tools = Array.isArray(listBody?.result?.tools)
      ? listBody.result.tools.map(x => String(x?.name || '')).filter(Boolean).slice(0, 500)
      : [];
    return { ok: true, status: 'ok', tools, toolCount: tools.length, checkedAt };
  } catch (e) {
    if (e?.tooLarge) {
      return { ok: false, status: 'error', error: e.message, checkedAt };
    }
    const isTimeout = timedOut || e?.name === 'TimeoutError' || (e?.name === 'AbortError' && !signal?.aborted);
    return {
      ok: false,
      status: 'error',
      timedOut: isTimeout,
      error: scrubSecrets(isTimeout ? '连接检查超时' : (e.message || '网络请求失败'), allSecrets).slice(0, 300),
      checkedAt,
    };
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onParentAbort);
  }
}

async function checkServer(entry, options = {}) {
  const transport = entry.transport || (entry.url && !entry.command ? 'http' : 'stdio');
  if (transport === 'http') return checkHttpServer(entry, options);
  return checkStdioServer(entry, options);
}

// ---------------------------------------------------------------- 高层编排：单机 apply / check（供 VPS 与节点共用）

function findSourceItem(scanned, key, preferredTool) {
  const matches = scanned.items.filter(it => it.key === key || it.name === key);
  if (!matches.length) return null;
  if (preferredTool) {
    const hit = matches.find(it => it.source.tool === preferredTool);
    if (hit) return hit;
  }
  return matches[0];
}

function applyAction(home = os.homedir(), req = {}, options = {}) {
  const action = String(req.action || '');
  if (!['sync', 'install', 'remove', 'upgrade', 'restore', 'enable', 'disable'].includes(action)) {
    throw fault(400, '不支持的操作类型：' + action);
  }
  if (action === 'enable' || action === 'disable') {
    validateApplyPayload(req);
    return require('./tools-switch.js').toggle(home, req, { hostPlatform: options.hostPlatform || process.platform, projects: options.projects });
  }
  if (action === 'restore') {
    validateApplyPayload(req);
    return require('./tools-quarantine.js').restore(home,req,options.hostPlatform);
  }
  const targets = Array.isArray(req.to) && req.to.length ? req.to : toolIds();
  for (const t of targets) {
    if (!isSupportedTool(t)) throw fault(400, '不支持的目标执行者：' + t);
  }

  const hostPlatform = options.hostPlatform || process.platform;
  const scanned = scan(home, req.accountsMap, { projects: options.projects });
  const applied = [];
  const skipped = [];
  const conflicts = [];
  const errors = [];

  if (action === 'sync') {
    const source = findSourceItem(scanned, req.key, req.from);
    if (!source) throw fault(404, '找不到要同步的条目');
    if (source.claudeOnly) throw fault(400, 'claude.ai 账号连接器无法同步到其他家');
    const fromTool = source.source.tool;

    if (source.kind === 'skill') {
      for (const toTool of targets) {
        if (toTool === fromTool) { skipped.push({ tool: toTool, why: '源工具已有' }); continue; }
        const res = syncSkill({
          home,
          fromTool,
          toTool,
          dirName: source.dirName || source.name,
          catalogId: req.resolvedMeta?.catalogId,
          accounts: req.accounts?.[toTool] || (Array.isArray(req.accounts) ? req.accounts : undefined),
          overwrite: req.overwrite === true,
        });
        reportSkillWrite(res, toTool, source.name, '同步失败', { applied, skipped, conflicts, errors });
      }
      return { ok: errors.length === 0 && conflicts.length === 0, applied, skipped, conflicts, errors };
    }

    // 本机读取源条目的完整配置（含原 env / 原参数 / 原网址，不经过控制面或 API 返回）
    const rawEntry = readRawServerEntry(home, fromTool, source.source.slot || 'default', source.name, source.source.project, hostPlatform);
    const localEnv = (req.env && Object.keys(req.env).length ? req.env : rawEntry?.env) || undefined;
    const localHeaders = rawEntry?.headers || rawEntry?.http_headers || undefined;
    const spec = {
      name: source.name,
      transport: source.transport,
      command: rawEntry?.command || source.command,
      args: Array.isArray(rawEntry?.args) ? rawEntry.args : source.args,
      url: rawEntry?.url || rawEntry?.serverUrl || source.url,
      ...(localHeaders && { headers: localHeaders }),
    };
    const resolvedTrust = req.resolvedMeta?.trust || source.trust || 'local';
    const meta = { origin: 'vpsc', trust: resolvedTrust, catalogId:req.resolvedMeta?.catalogId, pin: source.pin || '', ...(source.repo && { repo: source.repo }) };

    for (const toTool of targets) {
      if (toTool === fromTool && !req.project && !req.accounts) {
        skipped.push({ tool: toTool, why: '源工具已有' });
        continue;
      }
      const caps = capsOf(toTool).tools;
      if (!caps.transports.includes(spec.transport)) {
        skipped.push({ tool: toTool, status: 'na', why: caps.httpUnsupportedWhy || '这家不支持此传输类型' });
        continue;
      }
      const res = writeTool(toTool, {
        home,
        accounts: req.accounts?.[toTool] || (Array.isArray(req.accounts) ? req.accounts : undefined),
        action: 'sync',
        name: spec.name,
        spec,
        project: req.project,
        env: localEnv,
        meta,
        overwrite: req.overwrite === true,
        hostPlatform,
        collectErrors: true,
        verifyHook: options.verifyHook,
      });
      if (res.appliedSlots.length) applied.push({ tool: toTool, kind: 'mcp', name: spec.name, slots: res.appliedSlots });
      if (res.skippedSlots.length && !res.appliedSlots.length && !res.conflicts.length && !res.errors.length) {
        skipped.push({ tool: toTool, why: res.skippedSlots[0].why });
      }
      for (const c of res.conflicts) conflicts.push(c);
      for (const err of res.errors) errors.push(err);
    }
    return { ok: errors.length === 0 && conflicts.length === 0, applied, skipped, conflicts, errors };
  }

  if (action === 'remove') {
    for (const toTool of targets) {
      const targetItem = scanned.items.find(it => it.source.tool === toTool && (it.key === req.key || it.name === req.key || it.name === req.name));
      if (!targetItem) {
        skipped.push({ tool: toTool, why: '未安装' });
        continue;
      }
      try {
        if (targetItem.kind === 'skill') {
          const res = removeSkill({
            home,
            tool: toTool,
            dirName: targetItem.dirName || targetItem.name,
            accounts: req.accounts?.[toTool] || (Array.isArray(req.accounts) ? req.accounts : undefined),
          });
          applied.push({ tool: toTool, kind: 'skill', name: targetItem.name, slots: res.removed });
        } else {
          const res = writeTool(toTool, {
            home,
            accounts: req.accounts?.[toTool] || (Array.isArray(req.accounts) ? req.accounts : undefined),
            action: 'remove',
            name: targetItem.name,
            project: req.project || targetItem.source.project,
            hostPlatform,
            collectErrors: true,
            verifyHook: options.verifyHook,
          });
          if (res.appliedSlots.length) applied.push({ tool: toTool, kind: 'mcp', name: targetItem.name, slots: res.appliedSlots });
          if (res.skippedSlots.length && !res.appliedSlots.length && !res.errors.length) {
            skipped.push({ tool: toTool, why: res.skippedSlots[0].why });
          }
          for (const err of res.errors) errors.push(err);
        }
      } catch (e) {
        errors.push({ tool: toTool, error: e.message, code: e.status || 400 });
      }
    }
    return { ok: errors.length === 0, applied, skipped, conflicts, errors };
  }

  // install / upgrade
  const spec = req.spec || {};
  const kind = spec.kind || 'mcp';
  const resolvedMeta = req.resolvedMeta || {};
  if (kind === 'skill') {
    const files = req.skillFiles || spec.files;
    for (const toTool of targets) {
      try {
        const res = installSkillFiles({
          home,
          toTool,
          dirName: spec.dirName || spec.name,
          files,
          accounts: req.accounts?.[toTool] || (Array.isArray(req.accounts) ? req.accounts : undefined),
          meta: {
            origin: 'vpsc',
            trust: resolvedMeta.trust || 'community',
            catalogId: resolvedMeta.catalogId,
            repo: resolvedMeta.repo || spec.repo,
            commit: resolvedMeta.commit || spec.commit,
            subdir: resolvedMeta.subdir || spec.subdir,
          },
          // 升级只换回环自己装的那份（installSkillFiles 对带 vpsc 标记的目录本来就放行）；手装的同名 Skill 要明说 overwrite 才盖
          overwrite: req.overwrite === true,
        });
        reportSkillWrite(res, toTool, spec.name || spec.dirName, '安装失败', { applied, skipped, conflicts, errors });
      } catch (e) {
        errors.push({ tool: toTool, error: e.message, code: e.status || 400 });
      }
    }
    return { ok: errors.length === 0 && conflicts.length === 0, applied, skipped, conflicts, errors };
  }

  const parsedPin = parsePinnedInstallSpec(spec);
  const meta = {
    origin: 'vpsc',
    trust: resolvedMeta.trust || 'community',
    pin: resolvedMeta.pin || parsedPin.pin || '',
    catalogId: resolvedMeta.catalogId,
    ...(spec.repo && { repo: spec.repo }),
  };
  for (const toTool of targets) {
    const caps = capsOf(toTool).tools;
    const transport = parsedPin.transport;
    if (!caps.transports.includes(transport)) {
      skipped.push({ tool: toTool, status: 'na', why: caps.httpUnsupportedWhy || '这家不支持此传输类型' });
      continue;
    }
    const res = writeTool(toTool, {
      home,
      accounts: req.accounts?.[toTool] || (Array.isArray(req.accounts) ? req.accounts : undefined),
      action,
      name: spec.name,
      spec,
      project: req.project,
      env: req.env,
      meta,
      overwrite: req.overwrite === true,
      hostPlatform,
      collectErrors: true,
      verifyHook: options.verifyHook,
    });
    if (res.appliedSlots.length) applied.push({ tool: toTool, kind: 'mcp', name: spec.name, slots: res.appliedSlots });
    if (res.skippedSlots.length && !res.appliedSlots.length && !res.conflicts.length && !res.errors.length) {
      skipped.push({ tool: toTool, why: res.skippedSlots[0].why });
    }
    for (const c of res.conflicts) conflicts.push(c);
    for (const err of res.errors) errors.push(err);
  }
  return { ok: errors.length === 0 && conflicts.length === 0, applied, skipped, conflicts, errors };
}

async function checkInstalled(home = os.homedir(), { tool, key, name, slot = 'default', project, timeoutMs, hostPlatform = process.platform, fetchFn, killTree, signal } = {}) {
  if (!isSupportedTool(tool)) throw fault(400, '不支持的执行者：' + tool);
  const scanned = scan(home, { [tool]: [slot] });
  const item = scanned.items.find(it => it.source.tool === tool && (it.key === key || it.name === name || it.name === key));
  if (!item || item.kind !== 'mcp') throw fault(404, '未找到要检查的 MCP 服务');
  const raw = readRawServerEntry(home, tool, item.source.slot || slot, item.name, project || item.source.project, hostPlatform);
  if (!raw) throw fault(404, '读不到 MCP 服务配置');
  const entry = {
    transport: item.transport,
    command: raw.command || item.command,
    args: Array.isArray(raw.args) ? raw.args : item.args,
    url: raw.url || raw.serverUrl || item.url,
    env: raw.env || {},
    headers: raw.headers || raw.http_headers || {},
  };
  const cappedTimeout = Number.isSafeInteger(timeoutMs) && timeoutMs > 0
    ? Math.min(MAX_CHECK_TIMEOUT_MS, Math.max(200, timeoutMs))
    : DEFAULT_CHECK_TIMEOUT_MS;
  return checkServer(entry, { tool, timeoutMs: cappedTimeout, hostPlatform, fetchFn, killTree, signal });
}

// ---------------------------------------------------------------- §6 敏感目录：社区插件检测

// 一家的 Skill 写入结果记进回包。同一家几个号里有的写成了、有的撞上同名手装的：两边都如实报
// （写成的号进 applied 并带上是哪几个号，调用方据此记操作记录；撞名的逐个号进 conflicts）。
function reportSkillWrite(res, tool, name, failText, out) {
  const okSlots = (res.applied || []).filter(a => !a.alreadySame).map(a => a.slot).filter(s => typeof s === 'string' && SLOT_RE.test(s));
  if (res.ok) out.applied.push({ tool, kind: 'skill', name });
  else if (okSlots.length) out.applied.push({ tool, kind: 'skill', name, slots: okSlots });
  if (res.ok) return;
  if (res.status === 'na') out.skipped.push({ tool, status: 'na', why: res.why });
  else if (res.status === 'conflict') {
    const rows = Array.isArray(res.conflicts) && res.conflicts.length ? res.conflicts : [{ why: res.why }];
    for (const c of rows) out.conflicts.push({ tool, status: 'conflict', ...(typeof c.slot === 'string' && SLOT_RE.test(c.slot) && { slot: c.slot }), why: c.why || res.why });
  } else out.errors.push({ tool, error: res.why || failText, code: 400 });
}

// 报给控制面的个人仓库插件名：只用来决定敏感目录拦不拦、拦的时候显示是谁。
// 名字不合协议（带空格、中文、长得像密钥）的换成占位名——照样要拦，但不能让一个怪名字把节点的上线报文整个作废；
// 配置读不懂时也给一个占位名：看不出里面有没有个人仓库插件，按有处理。
const WIRE_PLUGIN_NAME_RE = /^[A-Za-z0-9._-]{1,80}$/;
const UNREADABLE_PLUGIN = 'config-unreadable';
function wirePluginNames(names) {
  const out = [];
  let odd = 0;
  for (const n of names) {
    const name = WIRE_PLUGIN_NAME_RE.test(n) && !privateOutput(n) ? n : 'unnamed-' + (++odd);
    if (!out.includes(name) && out.length < 64) out.push(name);
  }
  return out;
}

function communityPluginsByTool(home = os.homedir(), accounts) {
  const raw = {};
  const scanned = scan(home, accounts);
  for (const item of scanned.items) {
    if (item.kind !== 'mcp' || item.trust !== 'community') continue;
    (raw[item.source.tool] ||= []).push(item.name);
  }
  for (const tool of Object.keys(scanned.errors || {})) (raw[tool] ||= []).push(UNREADABLE_PLUGIN);
  return Object.fromEntries(Object.entries(raw).map(([tool, names]) => [tool, wirePluginNames(names)]));
}

function communityPluginsFor(home = os.homedir(), tool, slot = 'default', projectPath, hostPlatform = process.platform) {
  if (!isSupportedTool(tool)) return [];
  let items = [];
  try { items = scanSlotConfig(home, tool, slot); } catch { return [UNREADABLE_PLUGIN]; }
  const normProj = projectPath ? normalizeProjectKey(projectPath, hostPlatform) : '';
  return wirePluginNames(items
    .filter(it => it.kind === 'mcp' && it.trust === 'community' && (
      it.source.scope === 'user' || (normProj && normalizeProjectKey(it.source.project, hostPlatform) === normProj)
    ))
    .map(it => it.name));
}

// 扫描结果出节点前收拾到协议上限以内：一条手装条目有超长参数、网址，或来源标记被手改成别的值，
// 不能让整份扫描被协议拒掉（回环永远走节点，那样整页都打不开）。显示用的字段截断；身份字段超限或内容像密钥的那一条不列。
function fitScanForWire(scanned, extraSensitive = () => false, catalogFields = false) {
  const cut = (s, n) => { const t = String(s ?? ''); return t.length > n ? t.slice(0, n - 1) + '…' : t; };
  const fit = (list) => {
    const items = [];
    for (const it of list || []) {
      if (items.length >= 500) break;
      if (String(it.key || '').length > 300 || String(it.name || '').length > 120 || String(it.dirName || '').length > 120) continue;
      const row = {
        ...it,
        command: cut(it.command, 300),
        args: (Array.isArray(it.args) ? it.args : []).slice(0, 64).map(a => cut(a, 300)),
        url: cut(it.url, 500),
        envKeys: (Array.isArray(it.envKeys) ? it.envKeys : []).slice(0, 64).map(k => cut(k, 120)),
        envCount: Math.min(64, Math.max(0, Number(it.envCount) || 0)),
        pin: cut(it.pin, 80),
        origin: it.origin === 'vpsc' ? 'vpsc' : 'manual',
        source: { ...it.source, file: cut(it.source?.file, 500), ...(it.source?.project !== undefined && { project: cut(it.source.project, 500) }) },
      };
      // 来源标记里的可信级别被手改成认不出的值：按个人仓库看（最严的一档）
      if (it.trust !== undefined && !['official', 'registry', 'community', 'local'].includes(it.trust)) row.trust = 'community';
      for (const [k, n] of [['commit', 64], ['repo', 160], ['hash', 80]]) if (row[k] !== undefined) row[k] = cut(row[k], n);
      if (!catalogFields || row.subdir?.length > 300) delete row.subdir;
      const text = JSON.stringify(row);
      if (privateOutput(text) || extraSensitive(text)) continue;
      items.push(row);
    }
    return items;
  };
  const errors = Object.fromEntries(Object.entries(scanned.errors || {}).map(([tool, msg]) => [tool, cut(msg, 400)]));
  return { ...scanned, items: fit(scanned.items), ...(Array.isArray(scanned.off) && { off: fit(scanned.off) }), errors };
}

module.exports = {
  fitScanForWire, readRawServerEntry, restoreRaw,
  takeRawEntry, setServerEnabled, setRepoMcpEnabled, setPluginEnabled,
  UNREADABLE_MSG,
  MAX_CHECK_TIMEOUT_MS,
  MAX_STDIO_STDOUT_BYTES,
  MAX_STDIO_STDERR_BYTES,
  MAX_HTTP_BODY_BYTES,
  MAX_SKILL_FILES,
  MAX_SKILL_FILE_BYTES,
  MAX_SKILL_TOTAL_BYTES,
  toolIds,
  isSupportedTool,
  isValidNpmPackageName,
  isValidPypiPackageName,
  normalizePypiName,
  normalizePinnedVersion,
  samePinnedVersion,
  isExactVersion,
  extractUrlSecrets,
  fileContentHash,
  isSafeRepoName,
  isSafeSubdir,
  isSafeSkillDirName,
  parsePinnedInstallSpec,
  validateSkillFilesList, skillManifest,
  validateApplyPayload,
  validateCheckPayload,
  validateCatalogProbe,
  discoverSlots,
  configFilePath,
  skillsDirPath, safeSkillDir, hashDirectory,
  normalizeProjectKey,
  resolveProjectKey,
  canonicalMcpIdentity,
  canonicalSkillIdentity,
  parseSkillFrontmatter,
  scrubSecrets,
  sanitizeUrlForPublic,
  sanitizeArgsForPublic,
  minimalSpawnEnv,
  resolveSpawn,
  scan,
  matrix,
  findSourceItem,
  writeTool,
  writeClaude,
  writeCodex,
  writeAgy,
  syncSkill,
  installSkillFiles,
  removeSkill,
  checkServer,
  checkInstalled,
  applyAction,
  communityPluginsByTool,
  communityPluginsFor,
};
