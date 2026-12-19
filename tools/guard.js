#!/usr/bin/env node
'use strict';
// 守卫规则：每修好一类问题，就在这里加一条机器能查的规则，让同类问题不再回来。
// 审查员（人或 AI）不用再重复找这些，专心找新问题。
//
// 做法是「棘轮」：tools/guard-baseline.json 记着每条规则在每个文件里的旧账数量。
//   - 数量超过旧账 → 失败（新代码不许再犯）
//   - 数量比旧账少 → 提示跑 --update 把旧账调低（只降不升）
//   - 确实是例外：在那一行末尾写「// guard:ok 原因」，不计数
//   - 新文件没有旧账，一条都不许犯
//
// 跑法：node tools/guard.js          检查（npm test、deploy --check、工作流验收都会跑）
//       node tools/guard.js --update 旧账只降不升地更新
//       node tools/guard.js --list   列出每条旧账的位置（还债用）
// 零依赖，Node 18+。

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const BASE_FILE = path.join(__dirname, 'guard-baseline.json');
const rel = (f) => path.relative(ROOT, f).split(path.sep).join('/');
const read = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } };
function ls(d, re, recursive = false) {
  const dir = path.join(ROOT, d);
  if (!fs.existsSync(dir)) return [];
  const files = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (recursive && e.isDirectory() && !['test', 'node_modules'].includes(e.name))
      files.push(...ls(path.join(d, e.name), re, true));
    else if (e.isFile() && re.test(e.name)) files.push(path.join(dir, e.name));
  }
  return files;
}

// 查哪些文件：服务端程序 + 本机程序（页面脚本另算，不在这批）
const SRC = [...ls('remote', /\.js$/), ...ls('local', /\.js$/), ...ls('tools', /\.js$/)];
const WAIVE = /guard:ok\b/;

// ---------------------------------------------------------------- 按行计数的规则
// 每条：id、说明（失败时给出改法）、哪些文件、怎么认一行
// 平台实现和专用工具的名单；新增目录默认也要扫。
function* scripts(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* scripts(file);
    else if (entry.isFile() && /\.[cm]?js$/.test(file)) yield file;
  }
}
const platformFiles = /^(?:remote\/platform\/|local\/(?:linux-box\.js$|win-))/;
const LINE_RULES = [
  {
    id: 'whole-usage-query',
    why: '查账沿用受保护文件的分块读取，禁止再把完整留存日志拆成行数组',
    files: f => f === 'remote/gateway.js',
    test: l => /usageText\([^)]*\)\s*\.split\(/.test(l),
  },
  {
    id: 'whole-log-read', deep: true,
    why: '事件重放和查账需要分块读，避免整份日志与行数组同时驻留',
    files: f => /^(?:cloud\/store|remote\/flow-(?:ledger|usage))\.js$/.test(f),
    test: l => /\breadFile(?:Sync)?\s*\(\s*(?:file\b|FILE\b|path\.join\(DIR,\s*f\))/.test(l),
  },
  {
    id: 'route-source',
    why: '路由脚本和主机参数不能展开进 PowerShell 源码，用 -File 或固定命令传参',
    files: f => f === 'local/server.js',
    test: l => /-Ip\b/.test(l) && /\$\{(?:cfg\.host|ROUTE_PS1)\}/.test(l),
  },
  {
    id: 'weak-health',
    why: '部署要求认证体检明确成功，不能用 HTTP 非 000 判断服务正常',
    files: f => f === 'tools/deploy.js',
    test: l => /(?:!=|-ne)\s*['"]?000\b/.test(l),
  },
  {
    id: 'chunk-decoding',
    why: '执行者输出可能在 UTF-8 字符中间切块，请按字节分行或增量解码',
    files: f => f === 'remote/code-driver.js',
    test: l => /\b(\w+)\s*(?:\+=|=\s*\(?\1\s*\+)\s*\w+\.toString\((?:['"]utf-?8['"])?\)/i.test(l),
  },
  {
    id: 'webhook-success', deep: true,
    why: '机器人回执须有明确成功码，缺字段不得按 0 处理',
    files: f => /^(?:cloud\/(?:alert|notify)|remote\/push)\.js$/.test(f),
    test: l => /\.(?:code|StatusCode|errcode)\s*(?:\?\?|\|\|)\s*0\b|\.json\(\)\.catch\(\(\)\s*=>\s*\(\{\}\)\)/.test(l),
  },
  {
    id: 'unchecked-flow-config',
    why: '工作流配置、流程进度和周报标记写入失败必须处理，不能直接报告成功',
    files: f => /^remote\/flow(?:-(?:usage|pipe))?\.js$/.test(f),
    test: l => /(?:^|[;{}])\s*writeJson\(\s*(?:CFG_FILE|SCHED_FILE|TPL_FILE|STATE|PF|RF|file|f)\s*,/.test(l),
  },
  {
    id: 'private-console-config',
    why: '本机配置可能含密钥，请用 platform.privateWrite 独占写入并原子替换',
    files: f => f === 'local/server.js',
    test: l => /\bCONFIG_FILE\s*\+|(?:writeFile|rename)(?:Sync)?\s*\([^;]*\bCONFIG_FILE\b/.test(l),
  },
  {
    id: 'auth-before-body', deep: true,
    why: '云端写接口读完请求体后要复核权限，避免把收包前的身份直接用于写入',
    files: f => f === 'cloud/server.js',
    test: l => /\b(?:anyAuth|session)\(req\).*await\s+readJson\(req\)/.test(l),
  },
  {
    id: 'bounded-cloud-json',
    why: '云端和更新源的 JSON 要限制解压后的实际字节数，请用 readResponseJson',
    files: f => /^(?:remote\/(?:board|cloud-account|phone-relay)|local\/update)\.js$/.test(f),
    test: l => /await\s+[\w.]+\.(?:json|arrayBuffer|text)\(\)/.test(l),
  },
  {
    id: 'config-stdin-echo', deep: true,
    why: '配置工具的输入可能含有嵌套凭据，只回显配置键名',
    files: f => f === 'cloud/conf.js',
    test: l => /console\.\w+\([^;]*\braw\b/.test(l),
  },
  {
    id: 'permission-request-timeout',
    why: '权限桥要限制收包时间，等待人工审批只发生在收齐正文之后',
    files: f => f === 'remote/code-driver.js',
    test: l => /\.(?:request|headers)Timeout\s*=\s*0\b/.test(l),
  },
  {
    id: 'unchecked-log-write', deep: true,
    why: '追加日志与快照必须检查 writeSync 的实际字节数，补齐短写后才能确认成功',
    files: f => /^(?:cloud\/store|remote\/(?:board-store|gateway|flow-ledger|flow-usage))\.js$/.test(f),
    test: l => /(?:^|[;{}])\s*fs\.writeSync\s*\(/.test(l),
  },
  {
    id: 'platform-code', why: '平台专用操作请放进 remote/platform/ 或对应的平台专用文件',
    files: f => /^(?:remote|local)\//.test(f) && !platformFiles.test(f),
    test: l => /process\s*\.\s*(?:getuid|getgid)\b|\bO_NOFOLLOW\b|process\.kill\(\s*-|['"]\/(?:proc|usr\/bin)\/|\bsystemctl\b/.test(l),
  },
  {
    id: 'platform-skip', why: '测试跳过条数只许减少，请在测试里明确验证各平台的行为',
    files: f => /(?:^|\/)test\/.*\.[cm]?js$/.test(f),
    test: l => /\bskip\s*:|\b(?:test|it|t)\.skip\s*\(/.test(l),
  },
  {
    id: 'release-trust-root',
    why: '发行版验签根由打包程序固定，运行环境不能替换公钥',
    files: (f) => f === 'local/edition.js' || f === 'local/update.js' || f === 'tools/publish-update.js',
    test: (l) => /process\.env(?:\.VPSC_UPDATE_PUBKEY|\[['"]VPSC_UPDATE_PUBKEY['"]\])/.test(l),
  },
  {
    id: 'shared-update-dir',
    why: '安装包要放在本次更新独占的私有目录，不在系统临时目录下用固定路径',
    files: f => f === 'local/update.js',
    test: l => /\bpath\.(?:join|resolve)\(\s*os\.tmpdir\(\)\s*,\s*['"`]/.test(l),
  },
  {
    id: 'private-backup-dir',
    why: '发行版备份和暂存目录要用 privateTempDir，在首次写入前核实当前用户的 ACL',
    files: (f) => f === 'local/setup.js',
    test: (l) => /\bfs\.mkdtempSync\(.*(?:stamp\(\)|key-export-|VPSC_BACKUP_DIR)/.test(l),
  },
  {
    id: 'window-ticket',
    why: '启动票必须在已有控制台进程内随机生成并交给窗口；HTTP 回复不能交付启动票',
    files: (f) => f === 'local/server.js' || f === 'local/caller-auth.js',
    test: (l) => /mac\(key, 'ticket'|(?:json\(res|res\.end).*auth\.(?:url|issue|browserCookie)\(|spawn\(win, \['--url', url|--app=\$\{url\}/.test(l),
  },
  {
    id: 'pipe-risk-filter',
    why: '流程自动合并前必须保留完整风险清单，包括模板要求人工批准的理由',
    files: (f) => f === 'remote/flow-pipe.js',
    test: (l) => /\brisks\([^)]*\)\s*\.filter\s*\(/.test(l),
  },
  {
    id: 'sandbox-home-file',
    why: '执行者 HOME 下的登录文件须从核实过的 fd 只读挂入，按宿主文件名挂载会重新跟随链接',
    files: (f) => ['remote/flow.js', 'remote/sandbox.js'].includes(f),
    test: (l) => /['"]--(?:ro-)?bind(?:-try)?['"]\s*,[^,]+,\s*path\.join\(workerHome\s*,/.test(l),
  },
  {
    id: 'sandbox-network',
    why: '执行者和验收必须使用独立网络空间，执行者的公网访问走本单的 CONNECT 代理',
    files: (f) => ['remote/flow.js', 'remote/sandbox.js'].includes(f),
    test: (l) => l.includes('--share-net'),
  },
  {
    id: 'raw-write',
    why: '状态文件要原子写：用 remote/jsonfile.js 的 writeJson / writeText（先写临时文件再改名）。直接 writeFile 写到一半断电或磁盘满会把原文件写坏、互相覆盖（11-28 外部审查 P2）。确实不是状态文件（日志、补丁、临时探针）就在行尾写 // guard:ok 原因',
    files: (f) => /^(remote|local)\//.test(f) && !/jsonfile\.js$/.test(f), // tools/ 下是打包脚本，写的是产物
    test: (l) => /\b(writeFileSync|fsp?\.writeFile|promises\.writeFile)\s*\(/.test(l),
  },
  {
    id: 'path-prefix',
    why: '判断路径在不在某个目录下，前缀要带分隔符：x.startsWith(DIR + path.sep)。只比前缀的话，旁边叫 DIR-old 的目录也会被放行（11-28 外部审查 P0 #4）',
    files: () => true,
    test: (l) => {
      const m = l.match(/\.startsWith\(\s*([A-Za-z_$][\w$.]*)\s*\)/);
      return Boolean(m && /^(PUB|ROOT|BASE|HOME|WT_DIR|[A-Z_]*_(DIR|ROOT|HOME|PATH))$|(Dir|Root|Home)$/.test(m[1]));
    },
  },
  {
    id: 'vendor-regex',
    why: '认供应商报错文案的正则（额度、余额、限流、登录过期）只许放在 remote/flow-classify.js，并在 test/fixtures/errors.json 里配真实样本。散在别处的正则，供应商改一句文案就会静默失效（11-28 外部审查 P1 #6）',
    files: (f) => !/flow-classify\.js$/.test(f),
    test: (l) => /\/[^/\n]*(usage.?limit|out of credits|insufficient.?balance|rate.?limit|too many requests|unauthori[sz]ed|sign in again|payment required)[^/\n]*\/[gimsuy]*/i.test(l),
  },
  {
    id: 'local-time',
    why: '服务端给人看的时间一律用 remote/time.js（北京时间）。toTimeString / toLocaleString / getHours 这类跟着 VPS 系统时区走，VPS 不在北京时区时日志、重试、冷却时间差 8 小时（台账 #43）。页面脚本 remote/web/ 在用户浏览器里跑、不受影响',
    files: (f) => /^remote\/[^/]+\.js$/.test(f) && !/time\.js$/.test(f),
    test: (l) => /\.(toTimeString|toLocaleString|toLocaleTimeString|toLocaleDateString|getHours|getMinutes|getSeconds|getDate|getDay|getMonth|getFullYear)\s*\(/.test(l),
  },
  // ---- 12-10 防封合规底盘（docs/claude-safety-and-stability-20261210.md S1/S2/S4）
  {
    id: 'local-anthropic-endpoint',
    why: '本机程序不直连 Anthropic 接口、不查额度：VPS 上的号只在 VPS 上查（出口和时区一致），凭证不出那台机器。本机节点查本机自己登录的号是例外，行尾写 // guard:ok 原因',
    files: (f) => /^local\//.test(f),
    test: (l) => /api\.anthropic\.com|claude\.ai\/api|claude-quota(?:\.js)?['"]/.test(l),
  },
  {
    id: 'claude-mcp-cli',
    why: '程序里不调 claude mcp add / remove：11-25 从程序调 claude 子命令清空过账号凭证。要挂工具用 --strict-mcp-config --mcp-config 临时带上，或按读改写方式编辑配置文件',
    files: (f) => /^(?:remote|local)\//.test(f),
    test: (l) => /\[\s*['"]mcp['"]\s*,\s*['"](?:add|add-json|remove)['"]|\bclaude\s+mcp\s+(?:add|add-json|remove)\b/.test(l),
  },
  {
    id: 'credential-write',
    why: '程序不写、不删、不搬 .credentials.json：登录凭证只由官方程序自己续期和改写，程序只读',
    files: (f) => /^(?:remote|local)\//.test(f),
    test: (l) => /credentials\.json/.test(l) && /\b(?:write\w*|rename\w*|unlink\w*|rmSync|rm|copyFile\w*|cpSync|cp|truncate\w*|O_WRONLY|O_RDWR|O_TRUNC|O_CREAT)\b/.test(l),
  },
  {
    id: 'agent-claude-cli',
    why: '常驻的 remote/agent.js 不起 claude 子命令（查版本看链接指向、查额度读凭证文件）：11-25 从 agent 调 claude 子命令清空过账号凭证',
    files: (f) => f === 'remote/agent.js',
    test: (l) => /\b(?:spawn|spawnSync|execFile|execFileSync|exec|execSync|run)\s*\(\s*(?:['"`][^'"`]*\bclaude\b|[\w.]*claude\w*\s*[,)(])/i.test(l),
  },
  {
    id: 'ssh-send-env',
    why: 'SSH 不往远端带本机环境变量（LANG、LC_*、代理……），远端环境和本机分开：不许写 SendEnv / SetEnv',
    files: () => true,
    test: (l) => /\b(?:SendEnv|SetEnv)\b/.test(l),
  },
  {
    id: 'empty-catch',
    why: '空的 catch {} 会把失败静默吞掉。要么处理（记日志、返回失败），要么在括号里写一句为什么可以忽略',
    files: () => true,
    test: (l) => /catch\s*(\(\s*\w*\s*\))?\s*\{\s*\}/.test(l),
  },
  {
    // 2f B2：测试偶发超时 / 竞态多次是硬等固定时间引起的。只认「等一个写死的数」，不管带截止的轮询、等待函数的定义、用定时器排事件的假对象
    id: 'test-hard-wait', deep: true,
    why: '测试里别硬等固定时间（慢机器偶发失败、快机器白等）：注入假时钟，或轮询等条件成立（while (!ok() && Date.now() < end) await delay(10)）',
    files: f => /(?:^|\/)test\/.*\.[cm]?js$/.test(f),
    test: (l) => !/\b(?:while|for)\s*\(|\bdo\s*\{/.test(l) && (/\bawait\s+(?:sleep|delay|wait|pause|setTimeout)\s*\(\s*\d/.test(l) ||
      /new\s+Promise\s*\(\s*\(?\s*(\w+)\s*\)?\s*=>\s*setTimeout\s*\(\s*\1\s*,\s*\d/.test(l)),
  },
  {
    id: 'phone-direct-network', deep: true,
    why: '界面请求要走 api / vps 或手机加密入口，直接联网可能把电脑内容发到云端',
    files: f => /^local\/public\/.*\.[cm]?js$/.test(f),
    test: l => /\bXMLHttpRequest\b|(?:^|[^\w$.])(?:(?:window|globalThis|self)\s*\??\.\s*)?fetch\s*(?:\?\.)?\s*\(/.test(l),
  },
  {
    // 语音 V2 ⑦：语音代码（含云端识别）和 Claude 账号完全隔开。fail-closed：行尾 guard:ok 不放行、旧账不算数，新文件按名字自动纳入
    id: 'voice-isolation', deep: true, strict: true,
    why: '语音代码（local/voice*.js、local/public/voice.js）不许引用 anthropic.com / claude.ai、不许改 process.env（云端 Key 只在内存和私存文件里）、不许碰 ~/.claude* 凭据目录。这条不认 guard:ok，只能改代码',
    files: f => /^local\/voice[^/]*\.[cm]?js$/.test(f) || f === 'local/public/voice.js',
    test: l => /anthropic\.com|claude\.ai\b/i.test(l)
      || /\bprocess\.env\s*(?:\.\s*[\w$]+|\[[^\]]*\])?\s*(?:[-+*/|&?]{0,2})=(?!=)/.test(l)
      || /\bObject\.(?:assign|defineProperty|defineProperties)\s*\(\s*process\.env\b|\bdelete\s+process\.env\b|\bReflect\.(?:set|deleteProperty|defineProperty)\s*\(\s*process\.env\b/.test(l)
      || /[\\/'"`~]\.claude|\bCLAUDE_CONFIG_DIR\b/i.test(l),
  },
  {
    // 第 10 批 ④ T9：回环界面每次轮询都重画，直接赋 innerHTML 会冲掉选中、焦点、滚动位置并白白重排。现有处数进旧账只减不增
    id: 'loop-innerhtml', deep: true,
    why: '回环界面别直接写 .innerHTML =：走 setHtml / setH（内容没变不写 DOM）；一次性新建的弹层写 // guard:ok 原因',
    files: f => /^local\/public\/loop\/.*\.js$/.test(f),
    test: (l) => /\.innerHTML\s*=(?!=)/.test(l),
  },
];

// ---------------------------------------------------------------- 整体规则（返回问题清单）
// 每个问题：{ key, msg }；key 用来对旧账（同一个 key 在旧账里就放过）
function deployList() {
  const t = read(path.join(ROOT, 'tools/deploy.js'));
  const m = t.match(/const FILES = \[([^\]]*)\]/);
  return m ? [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]) : null;
}
// 每个 spawn / execFile 调用（到第一个「);」为止，最多 800 字）里出现 ssh / scp 程序就要有 sshEnv(；返回没带的行号
function sshSpawnsWithoutEnv(text) {
  const out = [];
  for (const m of text.matchAll(/\b(?:spawn|spawnSync|execFile|execFileSync)\s*\(/g)) {
    const end = text.indexOf(');', m.index);
    const call = text.slice(m.index, end < 0 ? m.index + 800 : Math.min(end, m.index + 800));
    const ssh = /\b(?:SSH_BIN|SCP_BIN)\b|['"/\\](?:ssh|scp)(?:\.exe)?['"]|OpenSSH[/\\](?:ssh|scp)|^\w+\s*\(\s*(?:ssh|scp)\s*,/.test(call);
    if (ssh && !/sshEnv\s*\(/i.test(call)) out.push(text.slice(0, m.index).split('\n').length);
  }
  return out;
}
// 起子进程的调用（含 exec/execFile 包装）要在调用本身写明 windowsHide；行尾 guard:ok 的不算（图形程序、只在 Linux 跑的）。
function spawnsWithoutHide(text) {
  const out = [];
  for (const m of text.matchAll(/\b(?:spawn|spawnSync|execFile|execFileSync|exec|execSync)\s*\(/g)) {
    const before = text.slice(Math.max(0, m.index - 24), m.index);
    if (/\bfunction\s+$/.test(before) || (/\.\s*$/.test(before) && !/\b(?:cp|child_process|childProcess)\s*\.\s*$/.test(before))) continue;
    let depth = 0, end = m.index + m[0].length - 1;
    for (; end < text.length; end++) {
      if (text[end] === '(') depth++;
      else if (text[end] === ')' && !--depth) break;
    }
    const call = text.slice(m.index, end + 1), lineEnd = text.indexOf('\n', m.index);
    if (/windowsHide/.test(call) || WAIVE.test(text.slice(m.index, lineEnd < 0 ? undefined : lineEnd))) continue;
    out.push(text.slice(0, m.index).split('\n').length);
  }
  return out;
}
// ask() 的 html 正文按 HTML 原样插入：里面每个 ${…} 整段必须就是一次 esc(…) / Number(…) / 白名单渲染函数（它们自己逐项 esc）调用，
// 或者只在常量之间二选一的 ${a ? '甲' : '乙'}、计数 ${x.length}；${raw || esc(m)} 这类只沾了一点安全函数的不算。返回有问题的 ${ 所在行号。
const ASK_HTML_SAFE = new Set(['esc', 'Number', 'fileList', 'conflictList', 'conflictBlock', 'svSyncWarn', 'flApproveWhat', 'flRisk', 'quitNote', 'fmtBytes']);
// 整段表达式是不是正好一次安全函数调用：开括号配对的闭括号必须是最后一个字符（跳过字符串和模板里的括号）
function wholeSafeCall(expr) {
  const e = expr.trim(), m = /^([A-Za-z_$][\w$]*)\s*\(/.exec(e);
  if (!m || !ASK_HTML_SAFE.has(m[1])) return false;
  let depth = 0;
  for (let i = m[0].length - 1; i < e.length; i++) {
    const c = e[i];
    if (c === '"' || c === "'") { for (i++; i < e.length && e[i] !== c; i++) if (e[i] === '\\') i++; continue; }
    if (c === '`') { for (let d = 0, k = i + 1; k < e.length; k++) { if (e[k] === '\\') k++; else if (e[k] === '{') d++; else if (e[k] === '}') d--; else if (e[k] === '`' && !d) { i = k; break; } } continue; }
    if (c === '(') depth++;
    else if (c === ')' && !--depth) return i === e.length - 1;
  }
  return false;
}
function askHtmlUnescaped(text) {
  const str = (i) => { const q = text[i]; for (i++; i < text.length && text[i] !== q; i++) if (text[i] === '\\') i++; return i + 1; };
  const holes = []; // 模板里每个 ${…}：[起点, 终点]
  function tpl(i) {
    for (i++; i < text.length && text[i] !== '`'; i++) {
      if (text[i] === '\\') { i++; continue; }
      if (text[i] === '$' && text[i + 1] === '{') { const end = group(i + 1); holes.push([i, end]); i = end - 1; }
    }
    return i + 1;
  }
  function group(i) { // text[i] 是开括号，返回配对的闭括号之后
    for (let depth = 0; i < text.length;) {
      const c = text[i];
      if (c === '"' || c === "'") { i = str(i); continue; }
      if (c === '`') { i = tpl(i); continue; }
      if ('([{'.includes(c)) depth++;
      else if (')]}'.includes(c) && !--depth) return i + 1;
      i++;
    }
    return i;
  }
  function valueEnd(i) { // 一个属性值到同层的 , } ) 为止
    while (i < text.length) {
      const c = text[i];
      if (c === '"' || c === "'") i = str(i);
      else if (c === '`') i = tpl(i);
      else if ('([{'.includes(c)) i = group(i);
      else if (',})'.includes(c)) return i;
      else i++;
    }
    return i;
  }
  const literalsOut = (s) => s.replace(/'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"/g, "''");
  const safe = (expr) => {
    if (wholeSafeCall(expr) || /^\s*[\w$.]+\.length\s*$/.test(expr)) return true;
    // 去掉字符串和里层模板后，问号后面只剩冒号：结果只在常量里挑
    let flat = '', k = 0;
    while (k < expr.length) { if (expr[k] === '`') { let d = 0; for (k++; k < expr.length && (expr[k] !== '`' || d); k++) { if (expr[k] === '\\') k++; else if (expr[k] === '{') d++; else if (expr[k] === '}') d--; } k++; flat += "''"; } else flat += expr[k++]; }
    flat = literalsOut(flat).replace(/''/g, '');
    return /^[^?]*\?\s*:\s*$/.test(flat);
  };
  const out = new Set();
  for (const m of text.matchAll(/(?<![\w$.])ask\s*\(/g)) {
    if (/\bfunction\s+$/.test(text.slice(Math.max(0, m.index - 12), m.index))) continue;
    const callEnd = group(m.index + m[0].length - 1);
    const call = text.slice(m.index, callEnd);
    for (const h of call.matchAll(/(?<![\w$.])html\s*:/g)) {
      const from = m.index + h.index + h[0].length;
      holes.length = 0;
      valueEnd(from);
      // 安全调用里面的模板（比如 fileList(xs.map((x) => `${x}`)) 的参数）由那个函数自己负责，不再单查
      // 常量二选一里的模板照查（`${n ? `（${n} 个）` : ''}` 里的 ${n} 要单独过）
      const ok = holes.filter(([a, b]) => a >= from && wholeSafeCall(text.slice(a + 2, b - 1)));
      for (const [a, b] of holes) {
        if (a < from || ok.some(([c, d]) => c <= a && b <= d) || safe(text.slice(a + 2, b - 1))) continue;
        const lineStart = text.lastIndexOf('\n', a) + 1, lineEnd = text.indexOf('\n', a);
        if (WAIVE.test(text.slice(lineStart, lineEnd < 0 ? undefined : lineEnd))) continue;
        out.add(text.slice(0, a).split('\n').length);
      }
    }
  }
  return [...out].sort((a, b) => a - b);
}
// 从执行机入口沿相对 require 追到条件加载的文件，不要求一并发布窗口程序的专属依赖。
function missingWorkerFiles(files, source) {
  const seen = new Set(), missing = [];
  function visit(f) {
    if (seen.has(f)) return;
    seen.add(f);
    if (!files.has(f)) { missing.push(f); return; }
    if (!f.endsWith('.js')) return;
    for (const [, ref] of source(f).matchAll(/\brequire\(\s*['"](\.\.?\/[\w./-]+)['"]\s*\)/g)) {
      const name = path.posix.join(path.posix.dirname(f), ref);
      visit(path.posix.extname(name) ? name : name + '.js');
    }
  }
  visit('local/node-agent.js');
  return missing;
}
// 同时扫调用点和分发。调用点能抓到刚加的界面入口，删除处理函数时，仍在调用的旧代码不能替它作证。
function phoneTiers(sources, table) {
  const issues = new Map(), paths = new Set(), methods = new Set(), dispatched = new Set();
  const byAction = new Set(Object.keys(table).filter(k => k.includes('#')).map(k => k.split('#')[0]));
  const registered = new Set(Object.keys(table).map(k => k.split(' ')[1]?.split('#')[0]));
  const problem = (key, msg) => issues.set(key, { key, msg });
  const route = /['"\x60](?:\/api(?:\/vps)?)?(\/(?:flow|board|api\/media)\/[\w.-]+(?:\/[\w.-]+)*)(?=['"\x60?#])/g;
  const need = (key, file) => {
    if (!Object.hasOwn(table, key)) problem(key, file + ' 缺少分级：' + key);
  };
  function record(m, p, file) {
    const k = m + ' ' + p;
    if (byAction.has(k)) return;
    dispatched.add(p);
    methods.add(k);
    need(k, file);
  }
  for (const [file, raw] of Object.entries(sources)) {
    const s = raw.replace(/^\s*\/\/.*$/gm, '');
    // 手机按钮也按完整的「方法 路径#动作」查表，不能因为这个路径有别的方法就通过。
    const buttons = /\b(?:can|flPhoneCan|bdCan|pCan)\s*(?:\?\.)?\s*\(\s*['"\x60]([a-zA-Z]+)['"\x60]\s*,\s*['"\x60](\/[\w./-]+)(?:\?[^'"\x60]*)?['"\x60](?:\s*,\s*['"\x60]([^'"\x60$\n]*)['"\x60])?\s*,?\s*\)/g;
    for (const [, verb, url, action] of s.matchAll(buttons)) {
      const p = url.replace(/^\/api\/vps\//, '/').replace(/^\/api\/(?=flow\/|board\/)/, '/');
      const key = verb.toUpperCase() + ' ' + p;
      need(key + (action ? '#' + action : ''), file);
    }
    for (const match of s.matchAll(route)) {
      const p = match[1];
      if (p !== '/flow/code' && !registered.has(p)) problem(p, file + ' 缺少分级：' + p);
      if (/\b(?:api|vps|fetch)\(\s*$/.test(s.slice(Math.max(0, match.index - 24), match.index))) {
        const tail = s.slice(match.index + match[0].length, match.index + match[0].length + 500);
        const args = tail.slice(tail.indexOf(match[0][0]) + 1); // 跳过字面量里的查询参数
        const method = /^\s*,\s*\{[^{};]*?\bmethod\s*:\s*['"\x60]([A-Z]+)['"\x60]/.exec(args)?.[1];
        if (method && !byAction.has(method + ' ' + p)) need(method + ' ' + p, file);
        else if (/^\s*\)/.test(args)) need('GET ' + p, file);
      }
    }
    for (const [, p, a] of s.matchAll(/['"\x60](?:\/api(?:\/vps)?)?(\/flow\/[\w./-]+)['"\x60]\s*,[^;]*?\baction['"\x60]?\s*:\s*['"\x60]([^'"\x60$\n]+)['"\x60]/g))
      if (byAction.has('POST ' + p)) need('POST ' + p + '#' + a, file);
    // fl-do 从按钮的 data-a 取动作名，发请求时已经是变量。
    for (const [tag] of s.matchAll(/<button\b[^>]*\bdata-act=["']fl-do["'][^>]*>/g)) {
      const action = /\bdata-a=["']([\w.-]+)["']/.exec(tag)?.[1];
      if (action) need('POST /flow/action#' + action, file);
    }
    // 这两个界面调用先拼前缀。带参数的 Code 读取在首个问号处截断，第二个实参是写入正文。
    if (file === 'local/public/loop/loop-code.js') {
      for (const [, p, mark] of s.matchAll(/\bapi\s*\(\s*['"\x60](\w[\w./-]*)(\?|['"\x60]\s*[,)])/g)) {
        const key = (mark.endsWith(',') ? 'POST' : 'GET') + ' /flow/code/' + p;
        if (!byAction.has(key)) need(key, file);
      }
      // 撤销直接传正文。其余会话动作还有 act({...})、先构造 body 再发、decide(按钮, 动作, ...) 三种写法。
      const literal = /\baction['"\x60]?\s*:\s*['"\x60]([^'"\x60$\n]+)['"\x60]/g;
      const session = s.replace(/\b(?:(?:api|vps|fetch)\s*\(\s*['"\x60](?:(?:\/api(?:\/vps)?)?\/flow\/code\/)?revert['"\x60]\s*,|nodeApi\s*\()\s*\{[^;]*?\}\s*\)/g, call => {
        if (!call.startsWith('nodeApi')) for (const [, a] of call.matchAll(literal))
          need('POST /flow/code/revert#' + a, file);
        return '';
      });
      for (const [, a] of session.matchAll(literal)) need('POST /flow/code/session#' + a, file);
      for (const [, a] of session.matchAll(/\bdecide\s*\([^,;]+,\s*['"\x60]([^'"\x60$\n]+)['"\x60]/g))
        need('POST /flow/code/session#' + a, file);
    }
    for (const [, p] of s.matchAll(/\bbdPost\(\s*['"\x60]([\w./-]+)['"\x60]/g)) need('POST /board/' + p, file);
    if (file === 'local/public/app.js' || file.startsWith('local/public/loop/')) {
      for (const [, p] of s.matchAll(/['"\x60](\/api\/[\w.-]+(?:\/[\w.-]+)*)(?=['"\x60?#])/g))
        if (!/^\/api\/(?:vps|flow|board)(?:\/|$)/.test(p) && !registered.has(p)) problem(p, file + ' 缺少分级：' + p);
    }
    if (file.startsWith('local/public/') || file.startsWith('local/phone-') || file === 'remote/phone-relay.js') continue;
    for (const [, p] of s.matchAll(/['"\x60](\/[\w.-]+(?:\/[\w.-]+)*)['"\x60]/g)) {
      if (!/^\/(?:flow|board|api\/media)\//.test(p)) paths.add(p);
    }

    // 直接比较路径和方法（两种顺序）、分支里判断方法、同一个方法分发一组路径。
    const dispatch = file === 'remote/flow.js' ? s.slice(Math.max(0, s.indexOf('async function dispatch('))) : s;
    if (/const signedRoute = p === ['"]\/flow\/window-action['"]/.test(dispatch)) paths.add('/flow/window-action');
    for (const match of dispatch.matchAll(/\bif\s*\(([^;{}]{1,450}?)\)\s*(?=\{|return\b|throw\b)/g)) {
      const cond = match[1];
      if (/^(?:feishu|phone) && !|^!\(M ===/.test(cond)) continue; // 旧页、飞书的访问限制不是分发
      const routes = [...cond.matchAll(route)].map(m => m[1]);
      // 其他只在电脑用的接口也核对已登记的方法，未用到的 VPS 专属接口不用随手机下发。
      if (!routes.length) {
        for (const [, p] of cond.matchAll(/\b(?:p|route|path|pathname)\s*===?\s*['"\x60](\/[\w.-]+(?:\/[\w.-]+)*)['"\x60]/g))
          if (registered.has(p)) routes.push(p);
      }
      if (!routes.length || !/\b(?:p|route|path|pathname|url\.pathname)\s*===?|\.includes\((?:p|route|path)\)/.test(cond)) continue;
      for (const p of routes) paths.add(p);
      const verbs = [...cond.matchAll(/\b(?:M|method|req\.method)\s*===?\s*['"\x60](GET|POST|PUT|DELETE|PATCH|HEAD)['"\x60]/g)].map(m => m[1]);
      if (/\['GET', 'HEAD'\]\.includes\(method\)/.test(cond)) verbs.push('GET', 'HEAD');
      if (file === 'remote/board.js' && !verbs.length && match.index > s.indexOf("if (method === 'GET') {") && match.index < s.indexOf("if (method === 'POST' && p === '/board/github'")) verbs.push('GET');
      if (!verbs.length && routes.length === 1 && /^p === /.test(cond)) {
        const tail = dispatch.slice(match.index + match[0].length);
        const nested = tail.slice(0, tail.search(/\n\s*if \(p === ['"]\//));
        for (const [, v] of nested.matchAll(/\bM\s*[!=]==\s*['"](GET|POST|PUT|DELETE|PATCH|HEAD)['"]/g)) verbs.push(v);
      }
      for (const p of routes) for (const verb of verbs) record(verb, p, file);
    }
    if (file === 'remote/flow.js' || file === 'remote/code-session.js') {
      // 按分发段划开，防止同名动作登记到另一个接口也能过。若分发写法变了，末尾反查会报「没找到动作」。
      const routes = [...dispatch.matchAll(/\bif\s*\(\s*p\s*===?\s*['"\x60](\/flow\/[\w./-]+)['"\x60]\s*&&\s*M\s*===?\s*['"\x60]([A-Z]+)['"\x60]/g)];
      for (const [i, route] of routes.entries()) {
        const [, p, verb] = route;
        if (verb !== 'POST' || file === 'remote/flow.js' && !byAction.has(verb + ' ' + p)) continue;
        const block = dispatch.slice(route.index, routes[i + 1]?.index);
        for (const [, a] of block.matchAll(/(?:\b(?:b\.)?action\s*===?|\bcase)\s*['"\x60]([^'"\x60$\n]+)['"\x60]/g))
          record(verb, p + '#' + a, file);
        for (const [, list] of block.matchAll(/\[([^\[\]]+)\]\.includes\((?:b\.)?action\)/g))
          for (const [, a] of list.matchAll(/['"]([\w.-]+)['"]/g)) record(verb, p + '#' + a, file);
      }
    }
  }

  // 这些分支把方法放在外层，或把请求交给另一个模块后才读正文。
  for (const p of ['/flow/relay', '/flow/cloud', '/flow/link', '/flow/pipes', '/flow/runs', '/flow/gateway'])
    if (paths.has(p)) for (const m of ['GET', 'POST']) record(m, p, '分发');
  for (const p of ['/flow/window-action', '/api/media/open', '/api/media/preview'])
    if (paths.has(p)) record('POST', p, '分发');
  for (const [key, value] of Object.entries(table)) {
    const [m, p] = key.split(' ');
    const core = /^\/(?:flow|board|api\/media)\//.test(p);
    if (!/^(GET|POST|PUT|HEAD|DELETE|PATCH) \/[\w./-]+(?:#[\w.-]+)?$/.test(key) || !['act', 'view', 'pc'].includes(value))
      problem(key, '分级格式不对：' + key);
    else if (core || dispatched.has(p) ? !methods.has(key) : !paths.has(p)) problem(key, '登记了但没找到接口或动作：' + m + ' ' + p);
  }
  return [...issues.values()];
}

const WHOLE_RULES = [
  {
    id: 'phone-tiers',
    why: '电脑接口和手机分级表要逐项对应，新增路径、方法或动作时请登记 remote/phone-tiers.js',
    run() {
      const files = [...ls('remote', /\.[cm]?js$/, true), ...ls('local', /\.[cm]?js$/, true)];
      const sources = Object.fromEntries(files.filter(f => rel(f) !== 'remote/phone-tiers.js').map(f => [rel(f), read(f)]));
      return phoneTiers(sources, require('../remote/phone-tiers.js'));
    },
  },
  {
    id: 'worker-archive',
    why: '执行机自更新包必须包含节点入口的全部本地依赖，修改节点文件后还要重算版本摘要',
    run() {
      const node = require('../remote/node-code.js');
      const files = new Set(node.workerFiles().filter(f => fs.existsSync(path.join(ROOT, f))));
      const missing = missingWorkerFiles(files, f => read(path.join(ROOT, f)));
      if (JSON.stringify(node.localDigest()) !== read(path.join(ROOT, 'remote/node-code-reference.json')).trim())
        missing.push('remote/node-code-reference.json');
      return missing.map(key => ({ key, msg: key + ' 缺失或摘要过期，请检查 remote/node-code.js 的清单和输出' }));
    },
  },
  {
    id: 'windows-hide',
    why: '起子进程一律在调用里写 windowsHide: true：Windows 上漏了，每次运行都会弹出一个控制台窗口（12-10 回环节点每 3 秒跑 git rev-parse 闪窗）。图形程序或只在 Linux 跑的，行尾写 // guard:ok 原因',
    run() {
      const out = [];
      for (const f of [...ls('remote', /\.js$/), ...ls('remote/platform', /\.js$/), ...ls('local', /\.js$/), ...ls('local/win-box', /\.js$/)])
        out.push(...spawnsWithoutHide(read(f)).map((line) => ({ key: `${rel(f)}:${line}`, msg: `${rel(f)}:${line} 起子进程没写 windowsHide` })));
      return out;
    },
  },
  {
    // 12-19：ask() 正文曾按 HTML 原样插入，恢复确认框漏转义节点上报的公告号（b96a991）。现在 text 是纯文本，只有 html 要查
    id: 'ask-html',
    why: '确认框 ask(…, { html }) 按 HTML 原样插入：里面的 ${…} 要用 esc(…) 包上（或用逐项 esc 的渲染函数）；不需要排版就改传 text（纯文本，\\n 换行）。确认已转义的变量在那一行末尾写 // guard:ok 原因',
    run() {
      const out = [];
      for (const f of ls('local/public', /\.js$/, true))
        out.push(...askHtmlUnescaped(read(f)).map((line) => ({ key: `${rel(f)}:${line}`, msg: `${rel(f)}:${line} ask 的 html 正文里有没转义的 \${…}` })));
      return out;
    },
  },
  {
    id: 'deploy-list',
    why: '服务端程序 require 的每个文件都要在 tools/deploy.js 的 FILES 里，否则部署上去少一个文件、服务起不来',
    run() {
      const list = deployList(); if (!list) return [{ key: 'FILES', msg: '没在 tools/deploy.js 里找到 FILES 列表' }];
      const out = [];
      // remote/ 和 remote/platform/ 都查；子目录里的 ./x 按所在目录解析，./platform/x 这种带子目录的引用也要在清单里
      for (const f of [...ls('remote', /\.js$/), ...ls('remote/platform', /\.js$/)]) {
        const dir = path.relative(path.join(ROOT, 'remote'), path.dirname(f)).split(path.sep).join('/');
        for (const m of read(f).matchAll(/require\('\.\/([\w./-]+)'\)/g)) {
          const ref = dir ? dir + '/' + m[1] : m[1];
          const dep = ref.endsWith('.js') ? ref : ref + '.js';
          if (!list.includes(dep)) out.push({ key: dep, msg: `${rel(f)} 用到 ${dep}，但部署清单里没有` });
        }
      }
      return out;
    },
  },
  {
    id: 'ssh-env',
    why: '起 ssh / scp 一律带 env: sshEnv(...)（remote/platform/ssh-env.js 白名单环境）：不带的话本机 LANG、LC_*、代理、各家 key 会随用户 ssh 配置里的 SendEnv 发到 VPS / 执行机（12-10 防封 S1）',
    run() {
      const out = [];
      for (const f of [...SRC, ...ls('remote/platform', /\.js$/)]) out.push(...sshSpawnsWithoutEnv(read(f)).map((line) => ({ key: `${rel(f)}:${line}`, msg: `${rel(f)}:${line} 起 ssh 没带 sshEnv` })));
      return out;
    },
  },
  {
    id: 'untested-module',
    why: '服务端每个模块都要有测试（remote/test/*.test.js 里 require 它）。旧模块记在旧账里、补一个划掉一个；新模块一律要带测试',
    run() {
      const tested = new Set();
      for (const t of ls('remote/test', /\.test\.js$/)) for (const m of read(t).matchAll(/require\('\.\.\/([\w.-]+)'\)/g)) tested.add(m[1].endsWith('.js') ? m[1] : m[1] + '.js');
      return ls('remote', /\.js$/).map((f) => path.basename(f)).filter((n) => !tested.has(n)).map((n) => ({ key: n, msg: `remote/${n} 没有测试` }));
    },
  },
];

// ---------------------------------------------------------------- 跑
// 这一行算不算违规：注释行不算；行尾 guard:ok 只对非 strict 规则放行
const lineHits = (r, l) => !((WAIVE.test(l) && !r.id.startsWith('platform-') && !r.strict) || /^\s*(\/\/|\*)/.test(l) || !r.test(l));
function scan() {
  const counts = {}; const where = {};
  for (const r of LINE_RULES) { counts[r.id] = {}; where[r.id] = {}; }
  const original = new Set(SRC);
  const all = new Set([...SRC, ...ls('cloud', /\.js$/), ...['remote','local','tools/test'].flatMap(d => [...scripts(path.join(ROOT, d))])]);
  for (const f of all) {
    const lines = read(f).split(/\r?\n/);
    for (const r of LINE_RULES) {
      if (!original.has(f) && !['platform-code', 'platform-skip'].includes(r.id) && !r.deep) continue; // deep：子目录（测试）也扫
      if (!r.files(rel(f)) || f === __filename) continue; // 规则自己的正则别算
      lines.forEach((l, i) => {
        if (!lineHits(r, l)) return;
        counts[r.id][rel(f)] = (counts[r.id][rel(f)] || 0) + 1;
        (where[r.id][rel(f)] = where[r.id][rel(f)] || []).push(i + 1);
      });
    }
  }
  const whole = {};
  for (const r of WHOLE_RULES) whole[r.id] = r.run();
  return { counts, where, whole };
}

function main(argv) {
  const base = (() => { try { return JSON.parse(read(BASE_FILE)); } catch { return {}; } })();
  const cur = scan();
  const fail = []; const better = [];
  for (const r of LINE_RULES) {
    const b = (base.lines || {})[r.id] || {};
    const files = new Set([...Object.keys(b), ...Object.keys(cur.counts[r.id])]);
    for (const f of files) {
      const n = cur.counts[r.id][f] || 0, old = r.strict ? 0 : b[f] || 0; // strict：旧账不算数
      if (n > old) fail.push(`【${r.id}】${f} 第 ${cur.where[r.id][f].join('、')} 行：现在 ${n} 处，旧账只有 ${old} 处\n    ${r.why}`);
      else if (n < old) better.push(`${r.id} ${f}：${old} → ${n}`);
    }
  }
  for (const r of WHOLE_RULES) {
    const b = new Set((base.whole || {})[r.id] || []);
    for (const p of cur.whole[r.id]) if (!b.has(p.key)) fail.push(`【${r.id}】${p.msg}\n    ${r.why}`);
    const now = new Set(cur.whole[r.id].map((p) => p.key));
    for (const k of b) if (!now.has(k)) better.push(`${r.id} ${k}：已还清`);
  }

  if (argv.includes('--list')) {
    for (const r of LINE_RULES) for (const [f, ls] of Object.entries(cur.where[r.id])) console.log(`${r.id}\t${f}:${ls.join(',')}`);
    for (const r of WHOLE_RULES) for (const p of cur.whole[r.id]) console.log(`${r.id}\t${p.msg}`);
    return 0;
  }
  if (argv.includes('--update')) {
    // 只降不升：新增的违规不会被写进旧账（要么改掉，要么行尾写 guard:ok 原因）
    const next = { _说明: '守卫规则的旧账（见 tools/guard.js 开头）。只许变少：node tools/guard.js --update', lines: {}, whole: {} }, seeded = [];
    for (const r of LINE_RULES) {
      next.lines[r.id] = {};
      if (r.strict) continue; // fail-closed 的规则不建旧账
      // 新加的规则旧账里还没有这一项：按现状建这一条的旧账（之后同样只降不升）
      const b = (base.lines || {})[r.id] || {}, first = !base.lines || !base.lines[r.id];
      if (base.lines && first) seeded.push(r.id);
      for (const [f, n] of Object.entries(cur.counts[r.id])) { const keep = first ? n : Math.min(n, b[f] || 0); if (keep) next.lines[r.id][f] = keep; }
    }
    for (const r of WHOLE_RULES) {
      const b = new Set((base.whole || {})[r.id] || []), first = !base.whole;
      next.whole[r.id] = cur.whole[r.id].map((p) => p.key).filter((k) => first || b.has(k)).sort();
    }
    fs.writeFileSync(BASE_FILE, JSON.stringify(next, null, 2) + '\n'); // guard:ok 工具自己的旧账文件，手动跑
    console.log(base.lines ? `旧账已更新（只降不升）${better.length ? '：\n  ' + better.join('\n  ') : '，没有变化'}` : '第一次：按现状建了旧账');
    if (!base.lines) return 0;
    for (const id of seeded.filter(id => Object.keys(next.lines[id]).length)) console.log(`新规则 ${id} 按现状建了旧账：${Object.values(next.lines[id]).reduce((a, n) => a + n, 0)} 处`);
    const left = fail.filter(m => !seeded.some(id => m.startsWith(`【${id}】`)));
    if (left.length) console.log(`还有 ${left.length} 处新问题没写进旧账，要改掉或行尾写 // guard:ok 原因`);
    return left.length ? 1 : 0;
  }
  if (better.length) console.log(`守卫：有旧账还掉了，跑 node tools/guard.js --update 把旧账调低：\n  ${better.join('\n  ')}`);
  if (fail.length) {
    console.log(`守卫没通过（${fail.length} 处）：\n\n` + fail.join('\n\n'));
    return 1;
  }
  const owed = Object.values(base.lines || {}).reduce((s, o) => s + Object.values(o).reduce((a, b) => a + b, 0), 0) + Object.values(base.whole || {}).reduce((s, a) => s + a.length, 0);
  console.log(`守卫通过（${LINE_RULES.length + WHOLE_RULES.length} 条规则；旧账还剩 ${owed} 处）`);
  return 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));
module.exports = { phoneTiers, LINE_RULES, WHOLE_RULES, scan, main, lineHits, sshSpawnsWithoutEnv, spawnsWithoutHide, missingWorkerFiles, askHtmlUnescaped };
