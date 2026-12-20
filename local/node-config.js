'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const execFile = require('node:util').promisify(require('node:child_process').execFile);
const platform = require('../remote/platform/index.js');
const { inside } = platform;
const ids = ['codex', 'claude', 'agy', 'opencode'];
const nameOK = name => typeof name === 'string' && /^[\w.-]{1,40}$/.test(name) && !['.', '..', 'vps'].includes(name);
function searchDirs(value, paths = path) {
  const entries = (value || '').split(paths.delimiter);
  return (paths.sep === '\\' ? entries.map(dir => dir.replace(/^"(.*)"$/, '$1')) : entries).filter(paths.isAbsolute);
}
// N1 ③ 同时跑几单：concurrency 0 = 自动。上限按这台电脑算（每 2 个核、每 3 GiB 内存放 1 单，留 2 GiB 给系统，1–10），
// 跑的时候再按空闲内存 / CPU / 排队单量随时收放（run-slots.js）。新装默认自动，新手不用管；设了数字就按数字当上限。
const MAX_RUN = 10;
function autoCap(system = os) {
  const cores = typeof system.availableParallelism === 'function' ? system.availableParallelism() : system.cpus().length;
  const memGiB = system.totalmem() / 1024 ** 3;
  return Math.max(1, Math.min(MAX_RUN, Math.floor(cores / 2), Math.floor((memGiB - 2) / 3)));
}
const capOf = (cfg, system) => cfg.concurrency > 0 ? cfg.concurrency : autoCap(system);
// 用户自己装的执行者程序：PATH 上的，再看几个常见安装位置。找不到返回 ''
function userBin(id) {
  const bases = searchDirs(process.env.PATH);
  const candidates = bases.map(d => path.join(d, id + (process.platform === 'win32' ? '.exe' : '')));
  if (process.platform === 'win32') {
    const apps = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Programs');
    if (id === 'opencode') {
      candidates.push(path.join(apps, 'ai.opencode.desktop', 'resources', 'opencode-cli.exe'));
      // npm 全局装的：PATH 上只有 opencode.cmd（Node 不经 shell 起不了 .cmd），真程序在平台包的 bin\opencode.exe；官方安装脚本装在 ~\.opencode\bin
      const g = path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'npm', 'node_modules');
      candidates.push(path.join(g, '@opencode', 'cli', 'node_modules', '@opencode', 'cli-windows-x64', 'bin', 'opencode.exe'),
        path.join(g, '@opencode', 'cli-windows-x64', 'bin', 'opencode.exe'),
        path.join(g, 'opencode-ai', 'node_modules', 'opencode-windows-x64', 'bin', 'opencode.exe'),
        path.join(g, 'opencode-windows-x64', 'bin', 'opencode.exe'), path.join(os.homedir(), '.opencode', 'bin', 'opencode.exe'));
    }
    // npm 装的 Claude Code：PATH 上只有 claude.cmd（Node 不经 shell 起不了 .cmd），真程序在包里的 bin\claude.exe
    if (id === 'claude') candidates.push(path.join(os.homedir(), '.local', 'bin', 'claude.exe'), path.join(apps, 'claude-code', 'claude.exe'),
      path.join(apps, 'claude-code', 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'));
  }
  candidates.push(...extraBins(id));
  return candidates.find(f => fs.statSync(f, { throwIfNoEntry: false })?.isFile()) || '';
}
// 装在别处的执行者程序（解压版反重力、自己编的 Codex 之类）：环境变量 VPSC_EXTRA_BINS 写完整路径，多个用 ; 分隔（Linux 用 :），
// 文件名（去掉 .exe）对上执行者 id 的才算。只在新装时猜默认值用，设置页里填过的照旧以设置为准。
function extraBins(id, env = process.env, paths = path) {
  return searchDirs(env.VPSC_EXTRA_BINS, paths).filter(f => paths.basename(f).replace(/\.exe$/i, '').toLowerCase() === id);
}
// 回环下载的 OpenCode（local/opencode-bin.js、opencode-tool.js）：用户自己装的优先；只在设置里没填、或填的就是回环下的那份时才动
function withOpencode(cfg, dir) {
  const cur = cfg.executors?.opencode;
  if (!dir || !cur) return cfg;
  const bin = require('./opencode-bin.js').pick(cur.bin, dir, () => userBin('opencode'));
  return bin === cur.bin ? cfg : { ...cfg, executors: { ...cfg.executors, opencode: { ...cur, bin } } };
}
function defaults(dir) {
  const executors = {};
  for (const id of ids) executors[id] = { bin: userBin(id) };
  return withOpencode({ enabled: false, isolation: 'off', name: nameOK(os.hostname()) ? os.hostname() : 'home-pc', concurrency: 0, executors, projects: [] }, dir);
}
function cleanEnv() {
  return Object.fromEntries(Object.entries(process.env).filter(([k]) =>
    !/^(?:VPSC_|SSH_|GIT_|TUNNEL_|PSModulePath$|NODE_OPTIONS$)|(?:TOKEN|PASSWORD|PRIVATE_KEY|SECRET)(?:$|_)/i.test(k)));
}
const proxyName = /^(http_proxy|https_proxy|all_proxy|no_proxy)$/i;
function validProxyUrl(proxy) {
  try {
    return typeof proxy === 'string' && proxy.length > 0 && proxy.length <= 2048 && !/[\s\x00]/.test(proxy) &&
      ['http:', 'https:', 'socks5:', 'socks5h:'].includes(new URL(proxy).protocol);
  } catch { return false; }
}
function hasSlotProxy(config, id, slot) {
  const ex = config?.executors?.[id];
  if (!ex || !ex.slotProxies || typeof ex.slotProxies !== 'object') return '';
  const key = slot || 'default';
  return typeof ex.slotProxies[key] === 'string' && ex.slotProxies[key] ? ex.slotProxies[key] : '';
}
function executorProxy(config, id, slot) {
  const ex = config?.executors?.[id];
  if (!ex) return '';
  return hasSlotProxy(config, id, slot) || ex.proxy || '';
}
function proxySummary(proxyUrl) {
  try {
    const u = new URL(String(proxyUrl || ''));
    if (!['http:', 'https:', 'socks5:', 'socks5h:'].includes(u.protocol) || !u.hostname) return '';
    const port = Number(u.port) || (u.protocol === 'https:' ? 443 : u.protocol.startsWith('socks') ? 1080 : 80);
    const host = u.hostname.includes(':') ? `[${u.hostname}]` : u.hostname;
    return `${u.protocol.startsWith('socks') ? 'socks5://' : ''}${host}:${port}`;
  } catch { return ''; }
}
function executorProxyUrls(config, id) {
  const ex = config?.executors?.[id];
  if (!ex) return [];
  const out = [];
  if (ex.proxy) out.push(ex.proxy);
  if (ex.slotProxies && typeof ex.slotProxies === 'object') {
    for (const v of Object.values(ex.slotProxies)) if (typeof v === 'string' && v) out.push(v);
  }
  return [...new Set(out)];
}
function proxyEnv(address, source, gateway) {
  const env = Object.fromEntries(Object.entries(source).filter(([k]) => proxyName.test(k)));
  if (address) {
    for (const k of Object.keys(env)) if (k.toLowerCase() !== 'no_proxy') delete env[k];
    for (const k of ['HTTP_PROXY','HTTPS_PROXY','ALL_PROXY']) env[k] = env[k.toLowerCase()] = address;
  }
  if (gateway || address) {
    const bypass = Object.entries(env).filter(([k]) => k.toLowerCase() === 'no_proxy').flatMap(([,v]) => v.split(','));
    env.NO_PROXY = env.no_proxy = [...new Set([...bypass, 'localhost', '127.0.0.1', '::1'].filter(Boolean))].join(',');
  }
  return env;
}
function proxyGuard(proxy) {
  const needles = new Set(), shortNames = new Set();
  for (const [k, v] of Object.entries(proxy)) {
    if (!v || k.toLowerCase() === 'no_proxy') continue;
    needles.add(v);
    try {
      const u = new URL(v);
      if (u.username) {
        for (const name of [u.username, decodeURIComponent(u.username)]) {
          if (/^\w{1,3}$/.test(name)) shortNames.add(name);
          else needles.add(name);
        }
      }
      if (u.password) { needles.add(u.password); needles.add(decodeURIComponent(u.password)); }
      if (u.password) needles.add(Buffer.from(decodeURIComponent(u.username) + ':' + decodeURIComponent(u.password)).toString('base64'));
    } catch { /* 非标准的继承地址仍按原文核对。 */ }
  }
  if (!needles.size) return;
  const bytes = [...needles].flatMap(s => [Buffer.from(s), Buffer.from(s, 'utf16le')]);
  // 两侧斜杠通常是 Git 的 a/、b/ 前缀；实际地址和口令始终按原文字节核对。
  const names = shortNames.size && new RegExp('(?:^|[^a-zA-Z0-9_/])(?:' + [...shortNames].join('|') + ')(?![a-zA-Z0-9_/])');
  return value => {
    const data = Buffer.isBuffer(value) ? value : Buffer.from(String(value));
    return bytes.some(part => data.includes(part)) || Boolean(names && (names.test(data.toString()) || names.test(data.toString('utf16le'))));
  };
}
function publicConfig(config) {
  return { ...config, executors: Object.fromEntries(ids.map(id => {
    const { bin, proxy, slotProxies } = config.executors[id];
    const slotEntries = slotProxies && typeof slotProxies === 'object' ? Object.entries(slotProxies) : [];
    const slotCount = slotEntries.length;
    const slotProxiesLabels = slotCount > 0 ? Object.fromEntries(slotEntries.map(([k, v]) => [k, proxySummary(v)])) : undefined;
    const proxyLabel = proxy ? proxySummary(proxy) : '';
    return [id, {
      bin,
      ...(proxy && { proxyConfigured: true, ...(proxyLabel && { proxyLabel }) }),
      ...(slotCount > 0 && { slotProxiesConfigured: slotCount, slotProxiesLabels }),
    }];
  })) };
}
// 系统 PATH 上没有时，用回环自己下的那份（git-tool.js；节点进程启动时 useOwnGit 告诉这里数据目录）
let ownGitData = '';
function useOwnGit(dataDir) { ownGitData = dataDir || ''; }
function gitBinary() {
  const name = process.platform === 'win32' ? 'git.exe' : 'git';
  const dirs = searchDirs(process.env.PATH);
  const bin = dirs.map(d => path.join(d, name)).find(f => fs.statSync(f, { throwIfNoEntry: false })?.isFile());
  if (bin) return bin;
  const own = ownGitData && require('./git-tool.js').find({ dataDir: ownGitData });
  if (!own) throw Error('找不到本机 Git');
  return own.git;
}
function projectPath(input, dir, home = os.homedir(), profiles = process.env.VPSC_EDITION === 'loop') {
  if (typeof input !== 'string' || !path.isAbsolute(input)) throw Error('项目需要绝对路径');
  const root = fs.realpathSync.native(input);
  const namedProfile = name => profiles && /^(?:\.codex-|\.agy-homes$|\.vpsc-account-trash$)/i.test(name);
  const protectedDirs = [dir, ...[process.env.LOCALAPPDATA, process.env.APPDATA, process.env.CODEX_HOME, process.env.CLAUDE_CONFIG_DIR].filter(x => x && path.isAbsolute(x)), path.join(home, 'AppData'), path.join(home, '.ssh'), path.join(home, '.codex'),
    path.join(home, '.claude'), ...(profiles && platform.windows ? [path.join(home, '.gemini', 'antigravity-cli')] : []), ...fs.readdirSync(home).filter(x => /^\.claude/i.test(x) || namedProfile(x)).map(x => path.join(home, x))];
  if (root.split(path.sep).some(n => /^(?:appdata|\.ssh|\.codex|\.claude.*)$/i.test(n) || namedProfile(n)) || inside(home, root) || root === path.parse(root).root || protectedDirs.some(d => inside(root, d) || inside(d, root)))
    throw Error('项目与受保护目录重叠');
  return root;
}
function checkGitRoot(root, top) {
  if (!inside(top, root) || !inside(root, top)) throw Error('项目必须是 git 仓库顶层');
  if (!inside(path.join(root, '.git'), root) || !fs.lstatSync(path.join(root, '.git')).isDirectory()) throw Error('Git 元数据必须在项目目录内');
  return root;
}
function projectRoot(input, dir, home, profiles, requireGit = true) {
  const root = projectPath(input, dir, home, profiles);
  if (!requireGit && !fs.existsSync(path.join(root, '.git'))) return root;
  let top;
  try { top = execFileSync(gitBinary(), ['-c', 'core.quotepath=false', 'rev-parse', '--show-toplevel'], { windowsHide: true, cwd: root, encoding: 'utf8', env: cleanEnv(), stdio: ['ignore','pipe','pipe'] }).trimEnd(); }
  catch { if (!requireGit) return root; throw Error('项目必须是 git 仓库顶层'); }
  return checkGitRoot(root, top);
}
// 开跑时不能同步等 Git，节点还要收取消请求。核对项目顶层时一起取 HEAD，空仓库也能认。
async function projectInfo(input, dir, { home, profiles, signal, requireGit = true } = {}) {
  signal?.throwIfAborted();
  const root = projectPath(input, dir, home, profiles);
  if (!requireGit && !fs.existsSync(path.join(root, '.git'))) return { root };
  let info;
  try {
    info = await execFile(gitBinary(), ['-c', 'core.quotepath=false', '-c', 'core.fsmonitor=false',
      'rev-parse', '--show-toplevel', '--revs-only', 'HEAD'], {
      windowsHide: true, cwd: root, encoding: 'utf8', env: cleanEnv(), timeout: 120000, signal,
    });
  } catch {
    signal?.throwIfAborted();
    if (!requireGit) return { root };
    throw Error('项目必须是 git 仓库顶层');
  }
  const [top, head = ''] = info.stdout.trimEnd().split(/\r?\n/);
  return { root: checkGitRoot(root, top), head };
}
// 登记项目（开放给回环的文件夹）：不要求已经是 git 仓库——主控对话、Code 会话马上能用，
// 第一次派任务时由 node-work.js ensureRepo 自动建快照（12-11 用户定）。
// 但别的仓库里面的子文件夹不收：副本、审阅都按仓库整体算，要选仓库最外层那一级。
function folderRoot(input, dir, home = os.homedir(), profiles = process.env.VPSC_EDITION === 'loop') {
  const root = projectRoot(input, dir, home, profiles, false);
  if (fs.existsSync(path.join(root, '.git'))) return root; // 有 .git 的在 projectRoot 里已核过是仓库顶层
  let top = '';
  try { top = execFileSync(gitBinary(), ['-c', 'core.quotepath=false', 'rev-parse', '--show-toplevel'], { windowsHide: true, cwd: root, encoding: 'utf8', env: cleanEnv(), stdio: ['ignore','pipe','pipe'] }).trimEnd(); }
  catch { /* 不在任何仓库里，或本机没装 Git：都按普通文件夹收 */ }
  if (top) throw Error('这个文件夹在 git 仓库「' + path.normalize(top) + '」里面，请选仓库最外层那一级');
  return root;
}
function childFields(p) {
  const { KINDS } = require('./project-map.js');
  if (!nameOK(p.parent) || !KINDS.includes(p.kind) || typeof p.summary !== 'string' || p.summary.length > 200) throw Error('子项目信息无效');
  return { parent: p.parent, kind: p.kind, summary: p.summary };
}
function strings(list) {
  if (!Array.isArray(list) || list.some(x => typeof x !== 'string' || !x || x.includes('\0'))) throw Error('项目清单格式无效');
  return list;
}
function minimumDisk(value) {
  const enabled = value.diskGuard ?? (value.isolation === 'bwrap');
  return enabled ? Math.round((value.diskGiB ?? 2) * 1024 ** 3) : 0;
}
function validate(value, dir, profiles, keepPaths = false) {
  const { validGiB } = require('../remote/run-slots.js');
  const intake = {};
  for (const k of ['autoConcurrency', 'autoResources']) if (value[k] !== undefined) {
    if (typeof value[k] !== 'boolean') throw Error('自动并发和负载开关需要布尔值');
    intake[k] = value[k];
  }
  for (const k of ['memReserveGiB', 'memPerJobGiB']) if (value[k] !== undefined) {
    if (!validGiB(value[k])) throw Error('内存设置应为 0.5–8 GiB');
    intake[k] = value[k];
  }
  if (value.tags !== undefined) require('../remote/node-proto.js').checkTags(value.tags);
  if (value.diskGiB !== undefined && (!Number.isFinite(value.diskGiB) || value.diskGiB <= 0 || value.diskGiB > 1048576)) throw Error('磁盘阈值无效');
  if (value.diskGuard !== undefined && typeof value.diskGuard !== 'boolean') throw Error('磁盘开关无效');
  const isolation = value.isolation === undefined ? 'off' : value.isolation;
  // bwrap 只用于 Linux 执行节点（每单一次性 bubblewrap，见 linux-box.js）。
  if (!['off', 'account', 'bwrap'].includes(isolation) || isolation === 'bwrap' && process.platform !== 'linux') throw Error('执行者隔离无效');
  if (!nameOK(value.name) || typeof value.enabled !== 'boolean') throw Error('节点名称或开关无效');
  if (!Number.isInteger(value.concurrency) || value.concurrency < 0 || value.concurrency > MAX_RUN) throw Error('并发（同时跑几单）应为 自动 或 1–' + MAX_RUN);
  const proto = require('../remote/node-proto.js');
  const executors = {};
  for (const id of ids) {
    const bin = value.executors?.[id]?.bin;
    if (typeof bin !== 'string' || bin && !path.isAbsolute(bin)) throw Error('执行者需要本机绝对路径');
    const proxy = value.executors[id].proxy;
    if (proxy !== undefined && proxy !== '' && !validProxyUrl(proxy)) throw Error('执行者代理地址无效');
    const rawSlots = value.executors[id].slotProxies;
    let slotProxies;
    if (rawSlots !== undefined) {
      if (!rawSlots || typeof rawSlots !== 'object' || Array.isArray(rawSlots)) throw Error('按账号代理配置格式无效');
      const cleaned = {};
      for (const [slotKey, slotUrl] of Object.entries(rawSlots)) {
        if (!proto.safeSlot(slotKey)) throw Error('按账号代理的账号名无效');
        if (slotUrl === undefined || slotUrl === '') continue;
        if (!validProxyUrl(slotUrl)) throw Error('按账号代理地址无效');
        cleaned[slotKey] = slotUrl;
      }
      if (Object.keys(cleaned).length) slotProxies = cleaned;
    }
    executors[id] = { bin, ...(proxy && { proxy }), ...(slotProxies && { slotProxies }) };
  }
  const seen = new Set();
  if (!Array.isArray(value.projects)) throw Error('项目列表格式无效');
  const projects = value.projects.map(p => {
    if (!nameOK(p.id) || seen.has(p.id) || typeof p.label !== 'string' || p.label.length > 260) throw Error('项目名称或编号无效');
    seen.add(p.id);
    if (strings(p.executors).some(id => !ids.includes(id))) throw Error('项目执行者无效');
    const copyIgnored = strings(p.copyIgnored);
    if (copyIgnored.some(g => /[:\\\0]|^\/|(^|\/)\.{1,2}(\/|$)|(^|\/)\.git(\/|$)/i.test(g))) throw Error('copyIgnored 必须是项目内的相对模式');
    // 与 VPS 一致：默认带上未跟踪未忽略的新文件（上限 2000 个 / 500 MB）和常见依赖目录，项目里仍可显式关掉。
    // 大文件夹下自动认出的子项目（local/project-map.js）：带上父项目编号、类型和一句话摘要，派单时 VPS 按它认路
    const child = p.parent === undefined ? {} : childFields(p);
    return { id: p.id, label: p.label, path: keepPaths ? p.path : folderRoot(p.path, dir, undefined, profiles), ...child, verify: strings(p.verify), copyIgnored,
      copyUntracked: p.copyUntracked !== false, copyDeps: require('../remote/sandbox.js').depsSetting(p.copyDeps), executors: p.executors,
      ...(p.trusted === true && !p.parent && { trusted: true }) }; // N1 ④ 允许开跑只问一次：只记在用户加进来的文件夹上，子项目跟着它
  }).filter((p, _, all) => !p.parent || all.some(o => o.id === p.parent && !o.parent)); // 大文件夹删了，子项目跟着撤
  return { enabled: value.enabled, ...intake,
    ...(value.tags?.length && { tags: [...new Set(value.tags)] }),
    ...(value.pauseOnBattery === true && { pauseOnBattery: true }),
    ...(value.lowerPriority === true && { lowerPriority: true }),
    ...(value.fewerWhenActive === true && { fewerWhenActive: true }),
    ...(value.diskGuard !== undefined && { diskGuard: value.diskGuard }),
    ...(value.diskGiB !== undefined && { diskGiB: value.diskGiB }),
    ...(isolation === 'bwrap' && value.resourceLimits && { resourceLimits: platform.resourceLimits(value.resourceLimits) }),
    ...(value.preventIdleSleep === false && { preventIdleSleep: false }),
    isolation, name: value.name, concurrency: value.concurrency, executors, projects };
}
function read(dir) {
  let cfg;
  try { cfg = { isolation: 'off', ...JSON.parse(platform.privateRead(path.join(dir, 'node.json'))) }; }
  catch (e) { if (e.code === 'ENOENT') return defaults(dir); throw Error('节点配置读取失败，请检查文件和权限'); }
  return withOpencode(cfg, dir);
}
function revision(dir) {
  const stat = name => fs.statSync(path.join(dir, name), { throwIfNoEntry: false });
  const cfg = stat('node.json'), check = stat('node-check');
  return cfg && [cfg.ino, cfg.mtimeMs, cfg.size, check?.ino, check?.mtimeMs].join('/');
}
function save(dir, cfg) { platform.privateWrite(path.join(dir, 'node.json'), JSON.stringify(validate(cfg, dir), null, 2)); }
function update(dir, changes, profiles) {
  const file = path.join(dir, 'node.json');
  const { withLock, replaceJson } = require('../remote/file-update.js');
  return withLock(file, ownsLock => {
    const current = read(dir);
    const patch = typeof changes === 'function' ? changes(current) : changes;
    // 单纯停用必须在项目移动后也能成功；项目清单仍取锁内读到的原值。
    const disable = patch.enabled === false && Object.keys(patch).length === 1;
    const validated = validate({ ...current, ...patch }, dir, profiles, disable);
    const config = { ...current };
    for (const key of Object.keys(patch)) {
      if (Object.hasOwn(validated, key)) config[key] = validated[key];
      else delete config[key];
    }
    if (!replaceJson(file, config, ownsLock)) throw Error('节点配置锁已过期，请重试');
    return config;
  });
}
function helloProject({ id, label, path, verify, parent, kind, summary }, sensitive, trusted = false) {
  const project = { id, label, path, ...(parent && { parent, kind, ...(summary && !sensitive(summary) && { summary }) }), ...(trusted && { trusted: true }) };
  try {
    const redlines = require('../remote/redlines.js').source(path);
    if (redlines && sensitive(redlines.text)) throw Error('红线规则文件不合法：含凭据');
    if (redlines) {
      require('../remote/redlines.js').parse(redlines.text, redlines.sha256);
      project.redlines = redlines;
    }
  } catch (e) { project.redlinesError = e.message; }
  try {
    const { privateOutput } = require('../remote/flow-private-output.js');
    const bad = s => sensitive(s) || privateOutput(s);
    if (Array.isArray(verify)) project.verify = verify.filter(cmd => cmd.trim() && cmd.length <= 500 && !bad(cmd)).slice(0, 64);
    const list = require('../remote/flow-verify.js').suggest(path)
      .filter(x => x && typeof x.cmd === 'string' && x.cmd.trim() && !bad(x.cmd) && !bad(x.why || ''))
      .slice(0, 4)
      .map(x => ({ cmd: x.cmd.trim().slice(0, 200), why: String(x.why || '').slice(0, 120) }));
    if (list.length) project.verifySuggest = list;
  } catch { /* 扫描推荐验收失败不影响节点登记 */ }
  return project;
}
// 这台电脑上这个文件夹（大文件夹的子项目看它的大文件夹）是否已允许开跑不再问
function trustedStart(cfg, project) {
  const root = project?.parent ? cfg.projects.find(p => p.id === project.parent) : project;
  return root?.trusted === true;
}
module.exports = { trustedStart, autoCap, capOf, MAX_RUN, nameOK, minimumDisk, searchDirs, extraBins, validProxyUrl, hasSlotProxy, executorProxy, executorProxyUrls, proxySummary, proxyEnv, proxyGuard, publicConfig, proxyName, helloProject, ids, defaults, validate, read, revision, save, update, cleanEnv, gitBinary, useOwnGit, projectRoot, projectInfo, folderRoot };
