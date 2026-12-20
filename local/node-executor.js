'use strict';
const { capsOf, slotsOn, dropGatewayEnv } = require('../remote/executor-caps.js');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { StringDecoder } = require('string_decoder');
const { opencodeConfig } = require('../remote/sandbox.js');
const platform = require('../remote/platform/index.js');
const { parseLine, answer } = require('../remote/node-output.js');
const actMod = require('../remote/exec-act.js');
const { claudeSettings } = require('./node-claude-permission.js');
const { cleanEnv, hasSlotProxy, executorProxy, proxyEnv, proxyName } = require('./node-config.js');
const { assertProxyReady } = require('./slot-proxy.js');

async function run(bin, args, opts = {}, { boxCommand, limits = platform, launch = spawnRun } = {}) {
  const { box } = opts;
  if (platform.windows && opts.ownerJob && !box) {
    const account = require('./win-box/account.js');
    await account.compile(opts.ownerJob);
    if (/\.[cm]?js$/i.test(bin)) { args = [bin, ...args]; bin = process.execPath; }
    return spawnRun(account.helper(opts.ownerJob), ['--owner-job', '--cwd', opts.cwd, ...(opts.rawCmd ? ['--cmd'] : []), '--', bin, ...args],
      { ...opts, cwd: opts.ownerJob, env: { ...(opts.env || cleanEnv()), VPSC_BOX_PARENT: String(process.pid) }, rawCmd: false, jobHelper: true });
  }
  if (box?.kind !== 'bwrap') return spawnRun(bin, args, opts);
  // Linux 节点：每次调用一个一次性 bubblewrap；执行者另起本单出网代理，收尾时关掉。
  return (async () => {
    if (opts.signal?.aborted) throw Error('已取消');
    if (/\.[cm]?js$/i.test(bin)) { args = [bin, ...args]; bin = process.execPath; }
    if (box.sensitive && [bin, ...args].some(box.sensitive)) throw Error('本机拒绝：命令行含当单凭据');
    const command = boxCommand || require('./linux-box.js').command;
    const [cmd, a, close] = await command(box, bin, args, { cwd: opts.cwd, verify: box.verify === true });
    try {
      const [wrapper, argv] = limits.limitCommand(cmd, a, box.resourceLimits);
      const result = await launch(wrapper, argv, { ...opts, box: undefined, cwd: '/', env: cleanEnv() });
      const reason = limits.limitFailure(result.code, result.stderr.toString());
      if (reason) throw Object.assign(Error(reason), { nodeLimit: true });
      return result;
    }
    finally { await close(); }
  })();
}
function spawnRun(bin, args, { cwd, env = cleanEnv(), signal, awake, timeout = 30000, input, line, onText, onSpawn, lowerPriority, activity, drainLines = false, rawCmd = false, box, jobHelper = false, truncate = false, limit = 32 << 20 } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(Error('已取消'));
    // npm 安装的 CLI 也可直接选择其 JS 入口，不经 cmd 转义提示词。
    if (/\.[cm]?js$/i.test(bin)) { args = [bin, ...args]; bin = process.execPath; }
    if (box) {
      if (box.sensitive && [bin, ...args].some(box.sensitive)) throw Error('本机拒绝：命令行含当单凭据');
      const account = require('./win-box/account.js');
      [bin, args] = account.boxed(box.dir, cwd, box.vars, bin, args, rawCmd);
      // 本人身份的助手从受保护的状态目录启动，只有它创建的低权限进程进入副本。
      cwd = box.dir;
      env = { ...account.boxEnv(env, box.includeProxy === true), VPSC_BOX_PARENT: String(process.pid) };
      rawCmd = false;
    }
    const p = spawn(bin, args, { cwd, env, windowsHide: true, detached: platform.processGroup, windowsVerbatimArguments: rawCmd,
      stdio: ['pipe','pipe','pipe'] });
    if (lowerPriority && p.pid) {
      try { os.setPriority(p.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* 程序已退出或系统不支持。 */ }
    }
    let failure, bytes = 0, buffer = '';
    const stdout = [], stderr = [], decoder = new StringDecoder('utf8');
    function stop(reason) {
      if (failure) return;
      failure = Error(reason);
      if (p.pid) {
        try {
          // 助手独占 KILL_ON_JOB_CLOSE 句柄，结束本人持有的助手即可结束跨账户的整棵树。
          if (box || jobHelper) p.kill();
          else platform.killTree(p.pid);
        } catch { failure = Error('无法结束进程树'); }
      }
    }
    const cancel = () => stop('已取消');
    const end = awake && awake() + timeout;
    let timer;
    const deadline = () => {
      const left = awake ? end - awake() : 0;
      if (left <= 0) stop('执行超时');
      else timer = setTimeout(deadline, Math.min(left, 2147483647));
    };
    timer = setTimeout(deadline, Math.min(timeout, 2147483647));
    signal?.addEventListener('abort', cancel, { once: true });
    // 拿到 PID 的回调可能立即中止。先挂好取消处理，确保整棵进程树一起停。
    if (p.pid) onSpawn?.(p.pid);
    function consume(s) {
      const rows = (buffer + s).split('\n'); buffer = rows.pop();
      for (const row of rows) {
        try { line(row.replace(/\r$/, '')); } catch { stop('执行者输出格式无效'); break; }
      }
    }
    function collect(chunk, chunks) {
      activity?.();
      onText?.(chunk.toString());
      const room = Math.max(0, limit - bytes);
      bytes += chunk.length;
      if (bytes <= limit) chunks.push(chunk);
      else if (!truncate) stop('执行输出超过上限');
      else if (room) chunks.push(chunk.subarray(0, room));
    }
    // 强停后管道可能还有已消费的 usage。保持原终止原因，只解析输出上限以内的数据。
    const readLines = () => line && (!failure || drainLines && bytes <= limit);
    p.stdout.on('data', chunk => {
      collect(chunk, stdout);
      if (readLines()) consume(decoder.write(chunk));
    });
    p.stderr.on('data', chunk => collect(chunk, stderr));
    p.once('error', error => { failure = Error((platform.windows && platform.antivirusHint(error)) || '无法启动本机程序'); });
    p.once('close', (code, sig) => {
      clearTimeout(timer); signal?.removeEventListener('abort', cancel);
      if (readLines()) consume(decoder.end() + '\n');
      if (failure) return reject(failure);
      resolve({ code: code ?? (sig === 'SIGXCPU' ? 152 : 1), ...(bytes > limit && { truncated: true }), stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) });
    });
    p.stdin.on('error', () => { /* 已退出的子进程可能提前关闭 stdin。 */ });
    p.stdin.end(input);
  });
}
const claudeDir = dir => path.join(dir, 'claude-node');
// 只读单要靠执行者自己的只读模式拦（没有外层只读挂载）：Linux 沙箱里的「只能外层拦」的执行者不算
const agentReadOnly = (s, box) => s.mode === 'read' && (capsOf(s.executor).readonly !== 'outer-box-only' || box?.kind !== 'bwrap');
function argsFor(s, project, cwd, prompt, sid, box, host = platform) {
  const caps = capsOf(s.executor);
  const read = agentReadOnly(s, box);
  if (!caps.resume.supported) sid = undefined;
  const model = flag => s.model ? [flag, s.model] : [];
  const effort = flag => s.effort ? [flag, s.effort] : [];
  const resume = flag => sid ? [flag, sid] : [];
  switch (s.executor) {
    case 'codex': return ['exec', ...(sid ? ['resume'] : []), '--json', '--skip-git-repo-check', '-c',
      // Codex 0.171 在 Windows 上 workspace-write 会被强制降成 read-only（11-30 实测 -c 与 -s 都一样），写单只能不开沙箱；
      // 11-30 用户定：本机写单不开沙箱，靠窗口逐单「允许开跑」；同日又实测 read-only 在 Win10 上连 type 都被拒（实验沙箱报
      // CreateRestrictedToken failed: 87），用户定只读单也不开沙箱：只读单的副本不取快照、用完即删
      'sandbox_mode="' + (process.platform === 'win32' ? 'danger-full-access' : read ? 'read-only' : 'workspace-write') + '"', ...model('-m'),
      ...(s.effort ? ['-c', 'model_reasoning_effort=' + JSON.stringify(s.effort)] : []), ...(sid ? ['--', sid] : ['-C', cwd, '--']), prompt];
    case 'claude': return ['-p', prompt, '--output-format', 'stream-json', '--verbose', '--permission-mode',
      ...(read ? ['plan'] : ['acceptEdits', '--allowedTools', 'Read', 'Edit', 'Write', 'Glob', 'Grep',
        'Bash(git status:*)', 'Bash(git diff:*)', ...project.verify.map(cmd => 'Bash(' + cmd + ')')]),
      '--tools', read ? 'Read,Glob,Grep' : 'Read,Edit,Write,Glob,Grep,Bash', '--strict-mcp-config', '--setting-sources', 'user',
      '--settings', claudeSettings(cwd, project.verify, box), ...model('--model'), ...resume('--resume')];
    // 无人值守的命令行版要跑命令只能放开确认（桌面版的 Turbo 它读不到）；Win10 上它的沙箱也用不了。
    // 11-30 用户定：写单和 Codex 一样放开、靠窗口逐单「允许开跑」；只读单仍是 plan（命令全拦，提示里附文件清单，见 execute）
    // Linux 节点的只读单靠只读挂载副本，跟 VPS 工作流一样不用 plan（plan 只写实现计划、不作答，12-02 实测）
    case 'agy': return ['--mode', ...(read ? ['plan'] : ['accept-edits', '--dangerously-skip-permissions']), ...model('--model'), ...effort('--effort'), '-p', prompt];
    // --standalone 给 Windows（账户沙箱和本人身份都要）；Linux 的 1.19.6 没有这个参数，带上就打印用法退出（12-02 实测）。
    // 桌面版 2.4.3 不带它时连到桌面后台常驻服务，用服务自己的配置，本单 OPENCODE_CONFIG_CONTENT
    // （网关 vpsc 提供方、external_directory=deny）全被忽略（12-07 实测，回环网关单报「模型不可用」）。
    case 'opencode': return ['run', ...((box ? box.kind !== 'bwrap' : host.windows) ? ['--standalone'] : []), '--format', 'json', ...(read ? ['--agent', 'plan'] : []), ...model('-m'), ...effort('--variant'), ...resume('--session'), '--', prompt];
    default: throw Error('本机拒绝：执行者无效');
  }
}
function executorEnv(id, dir, slot, owner = os.homedir(), host = platform) {
  const env = cleanEnv();
  if (capsOf(id).providerCredentials) env.OPENCODE_CONFIG_CONTENT = opencodeConfig();
  const { homeEnv } = capsOf(id).accounts;
  if (homeEnv === 'CLAUDE_CONFIG_DIR') {
    env.CLAUDE_CONFIG_DIR = claudeDir(dir);
    delete env.CLAUDECODE;
  }
  if (slot !== undefined) {
    const selected = require('../remote/node-proto.js').accountHome(owner, id, slot);
    if (homeEnv === 'profile-dir') {
      require('../remote/platform/account-cli.js').agyEnv(env, selected, host);
      for (const key of Object.keys(env)) if (/^(?:GEMINI|GOOGLE)_API_KEY$/i.test(key)) delete env[key];
    } else env[homeEnv] = selected;
  }
  // 选了登录号：进程继承的全局 key 不许抢在所选登录前生效；没配 key 的中转地址一律不带（订阅令牌不发去第三方）
  dropGatewayEnv(env, slot !== undefined);
  // 反重力每次启动都先下载新版（本机一直更新失败），网络慢时查版本要 60 多秒，节点检测时把它判成没装（11-30 实测）
  // 自动更新还会起后台进程、在 Windows 上闪控制台窗口，见 account-cli.js AGY_NO_UPDATE
  if (id === 'agy') Object.assign(env, require('../remote/platform/account-cli.js').AGY_NO_UPDATE);
  // N2 ④-2 / ②：PATH 最后接上回环自带的 node、简易 npm 和视频工具（Windows；装了真的照旧用真的）
  return require('./exec-tools.js').extendPath(env, dir, { platform: host });
}
function sealDeviceCode(loginPublic, code) {
  const key = require('../remote/node-proto.js').devicePublic(loginPublic);
  return require('crypto').publicEncrypt({ key, oaepHash: 'sha256' }, Buffer.from(code)).toString('base64');
}
async function deviceLogin(bin, dir, signal, show, launch = run) {
  let text = '', shown = false;
  const result = await launch(bin, ['login', '--device-auth'], { cwd: dir, env: executorEnv('codex', dir), signal,
    timeout: 10 * 60000, limit: 65536, onText(chunk) {
      if (shown) return;
      text = (text + chunk).slice(-4096);
      const clean = text.replace(/\x1b\[[0-9;]*m/g, '');
      if (!/https:\/\/auth\.openai\.com\/codex\/device(?:\s|$)/.test(clean)) return;
      const m = /^\s*([A-Z0-9]{4}-[A-Z0-9]{4,5})\s*$/m.exec(clean);
      if (m && /[\r\n]/.test(clean.slice(m.index + m[0].trimEnd().length))) { shown = true; text = ''; show(m[1]); }
    } });
  return result.code === 0;
}
async function probe(id, bin, dir, home = os.homedir(), profiles = process.env.VPSC_EDITION === 'loop', host = platform, launch = run, slot) {
  const result = { installed: false, loggedIn: false };
  if (!bin) return result;
  // agy 冷启动 --version 实测要 18 秒（11-30），models 29 秒（12-01 重启后），30 秒会被误判没登录，又不会自动重测
  const caps = capsOf(id), { homeEnv } = caps.accounts;
  const profile = profiles && caps.accounts.multiSlot && homeEnv !== 'profile-dir';
  const fileProfile = profiles && homeEnv === 'profile-dir' && slotsOn(id, host.windows ? 'win32' : 'linux');
  if (fileProfile) host.importAgyDefault(home, dir);
  const opts = { env: executorEnv(id, dir, profile || fileProfile ? slot || 'default' : undefined, home, host), timeout: id === 'agy' ? 90000 : 30000, cwd: dir, limit: 1 << 20 };
  try {
    const ver = await launch(bin, ['--version'], opts);
    if (ver.code || !ver.stdout.toString().trim()) return result;
    result.installed = true;
    const version = require('../remote/node-proto.js').cliVersion(ver.stdout);
    if (version) result.version = version;
    if (homeEnv === 'CLAUDE_CONFIG_DIR') {
      const auth = await launch(bin, ['auth', 'status'], opts);
      result.loggedIn = auth.code === 0 && JSON.parse(auth.stdout).loggedIn === true;
    } else if (homeEnv === 'CODEX_HOME') {
      result.loggedIn = (await launch(bin, ['login', 'status'], opts)).code === 0;
    } else if (fileProfile) {
      result.loggedIn = host.agyLoggedIn(home, slot || 'default');
      if (!slot && !result.loggedIn) {
        const root = path.join(home, '.agy-homes');
        if (fs.lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) result.loggedIn = fs.readdirSync(root, { withFileTypes: true })
          .some(entry => entry.isDirectory() && host.agyLoggedIn(home, entry.name));
      }
    } else if (homeEnv === 'profile-dir') {
      try {
        const auth = JSON.parse(fs.readFileSync(require('../remote/executor-caps.js').credentialPath(id, home), 'utf8'));
        result.loggedIn = Boolean(auth?.token?.access_token || auth?.token?.refresh_token);
      } catch {
        // Windows 版不写这个令牌文件（11-30 实测已登录也没有）：问它能用哪些模型，列得出来就算登录了，不耗额度
        const r = await launch(bin, ['models'], opts);
        result.loggedIn = r.code === 0 && /^\S+\t\S/m.test(r.stdout.toString());
      }
    } else {
      const { presets, readKey, storeDir } = require('../remote/opencode-auth.js');
      const store = storeDir(home);
      if (Object.keys(presets).some(provider => readKey(store, provider))) return { ...result, loggedIn: true };
      try {
        const auth = path.join(store, 'auth.json');
        result.loggedIn = Object.values(JSON.parse(fs.readFileSync(auth, 'utf8'))).some(entry =>
          entry?.type === 'api' && Boolean(entry.key) || entry?.type === 'oauth' && Boolean(entry.access || entry.refresh));
      } catch {
        // 桌面版 OpenCode 把 key 存在自己的库里、没有 auth.json（11-30 实测）：看 auth list 有没有已存的凭据
        const r = await launch(bin, ['auth', 'list'], opts);
        result.loggedIn = r.code === 0 && /\b(?:stored|oauth|api)\s*$/im.test(r.stdout.toString());
      }
    }
    if (profile && !slot && !result.loggedIn) {
      const prefix = '.' + id + '-';
      result.loggedIn = fs.readdirSync(home, { withFileTypes: true }).some(entry => {
        if (!entry.isDirectory() || !entry.name.startsWith(prefix)) return false;
        try {
          const info = JSON.parse(fs.readFileSync(path.join(home, entry.name, caps.credentialFiles[0]), 'utf8'));
          return Boolean(homeEnv === 'CLAUDE_CONFIG_DIR' ? info.claudeAiOauth?.accessToken : info.tokens?.access_token || info.OPENAI_API_KEY);
        } catch { return false; }
      });
    }
  } catch { /* 没有安装或尚未登录，不能接单。 */ }
  return result;
}
async function probeModels(id, bin, dir, home = os.homedir(), profiles = process.env.VPSC_EDITION === 'loop', host = platform, launch = run, slot) {
  const { parseModels, summarizeModels } = require('../remote/flow-model.js');
  const proto = require('../remote/node-proto.js');
  const empty = { models: [], modelCaps: {} };
  try {
    let raw = '';
    if (id === 'codex') {
      const dirs = [];
      if (profiles && slot) dirs.push(proto.accountHome(home, 'codex', slot));
      dirs.push(process.env.CODEX_HOME || path.join(home, '.codex'));
      if (profiles && !slot) {
        try {
          for (const e of fs.readdirSync(home, { withFileTypes: true })) {
            if (e.isDirectory() && e.name.startsWith('.codex-')) dirs.push(path.join(home, e.name));
          }
        } catch { /* 读不到家目录就跳过 */ }
      }
      for (const d of dirs) {
        try { raw = fs.readFileSync(path.join(d, 'models_cache.json'), 'utf8'); if (raw) break; } catch { /* 下一个目录 */ }
      }
      if (!raw) return empty;
      return summarizeModels('codex', parseModels('codex', raw));
    }
    if (!bin || (id !== 'opencode' && id !== 'agy')) return empty;
    const profile = profiles && host.windows && id === 'agy';
    const opts = { env: executorEnv(id, dir, profile ? slot || 'default' : undefined, home, host), timeout: id === 'agy' ? 90000 : 30000, cwd: dir, limit: 1 << 20 };
    const r = await launch(bin, ['models'], opts);
    if (r.code) return empty;
    return summarizeModels(id, parseModels(id, r.stdout.toString()));
  } catch { return empty; }
}
async function probeFreeModel(bin, dir, modelId, token, { standalone = false, home = os.homedir(), host = platform, launch = run } = {}) {
  const { probeArgs } = require('../remote/free-health.js');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-fh-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'probe.txt'), token + '\n', { mode: 0o600 }); // guard:ok 免费模型体检临时题目
    const r = await launch(bin, probeArgs(modelId, standalone), {
      cwd: tmpDir, env: executorEnv('opencode', dir, undefined, home, host), timeout: 120000, limit: 1 << 20,
    });
    return { out: r.stdout.toString(), err: r.stderr.toString() };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
// 最近一步摘要（act 事件）：步骤按 exec-act.js 从执行者事件里取，2 秒最多发一次；另每 30 秒报一次「进程还在」，
// 安静超过一分钟就量执行者进程树的 CPU 时间涨没涨（活着在忙 vs 可能卡住）。控制面按收到的时间折算（不靠两边时钟一致）。
const ACT_EVERY = 2000, ALIVE_EVERY = 30000, CPU_AFTER = 60000;
async function execute({ spec, project, cwd, dir, config, prompt, state, emit, signal, box, vars, gateway, activity, rememberError, awake, proxySource = process.env, host = platform, owner = os.homedir(), launch = run, treeCpu = require('../remote/proc-cpu.js').treeCpu, now = Date.now }) {
  const caps = capsOf(spec.executor);
  const out = state.out = { msgs: [], text: [], cmds: 0 };
  // 反重力只读单（plan 模式拦命令）：它没有列目录工具、命令又一律被拦，附上副本的文件清单并说明只能用 read_file（见 remote/agy-readonly.js）。
  // 中途进度仍按原提示开头找 transcript（补充接在末尾，不影响）。
  const runPrompt = capsOf(spec.executor).readonlyFileList && agentReadOnly(spec, box) ? prompt + require('../remote/agy-readonly.js').note(cwd, prompt) : prompt;
  // Linux 沙箱里副本在 /work：交给执行者的目录（Codex -C、Claude 钩子）用沙箱里的路径。
  const args = argsFor(spec, project, box?.inner ? box.inner(cwd) : cwd, runPrompt, state.sid, box, host);
  // vars：本人身份跑 Claude 时的当单临时配置目录（见 job-home.js profileClaude），盖掉账号目录
  let env = { ...executorEnv(spec.executor, dir, spec.accountSlot, owner, host), ...(vars || {}) };
  // Windows 助手清空继承环境，只从 --env 给低权限子进程传值。
  if (caps.providerCredentials && box && box.kind !== 'bwrap')
    box = { ...box, vars: { ...box.vars, OPENCODE_CONFIG_CONTENT: env.OPENCODE_CONFIG_CONTENT } };
  if (gateway && caps.gateway) {
    const base = JSON.parse(env.OPENCODE_CONFIG_CONTENT);
    // 本人身份直接启动时也只继承系统和目录变量，宿主的供应商凭据留在宿主。
    const paths = /^(?:home|userprofile|homedrive|homepath|appdata|localappdata|temp|tmp|tmpdir|xdg_(?:config|cache|data|state|runtime)_(?:home|dir))$/i;
    env = { ...require('./win-box/account.js').boxEnv(env),
      ...Object.fromEntries(Object.entries(env).filter(([key]) => paths.test(key))) };
    const vars = { OPENCODE_CONFIG_CONTENT: JSON.stringify({ ...base, provider: JSON.parse(gateway.config).provider }),
      VPSC_GATEWAY_AUTH: gateway.alias, ...(gateway.socket && { VPSC_GATEWAY_PORT: String(gateway.relay) }) };
    Object.assign(env, vars);
    if (box) box = { ...box, vars: { ...box.vars, ...vars }, gatewaySocket: gateway.socket };
  }
  if (box?.kind !== 'bwrap') {
    const slotProxy = hasSlotProxy(config, spec.executor, spec.accountSlot);
    if (slotProxy) await assertProxyReady(slotProxy, { slot: spec.accountSlot || 'default' });
    if (box) box = { ...box, includeProxy: true };
    for (const k of Object.keys(env)) if (proxyName.test(k)) delete env[k];
    Object.assign(env, proxyEnv(executorProxy(config, spec.executor, spec.accountSlot), proxySource, gateway));
  }
  let lastSign = now(), pid = 0, cpuPrev = null, busy = null, sampling = false, progress = null;
  const touch = () => { lastSign = now(); cpuPrev = null; busy = null; activity?.(); };
  const blind = () => caps.output === 'text' && !progress?.file; // 不写过程、也还没找到它的 transcript：中途看不到
  const sendAct = (alive = true) => {
    const v = actMod.view(out.act), t = now();
    emit({ kind: 'act', act: { ...(v && { step: v.step, kind: v.kind, tools: v.tools, files: v.files, stepAgo: Math.max(0, t - v.at) }),
      quietMs: Math.max(0, t - Math.max(lastSign, v?.at || 0)), alive, ...(busy !== null && { busy }), ...(blind() && { blind: true }) } });
  };
  const pushAct = actMod.throttle(() => sendAct(), ACT_EVERY, { now });
  const aliveTimer = setInterval(async () => {
    if (pid && !sampling && now() - lastSign >= CPU_AFTER) {
      sampling = true;
      try { const cur = await treeCpu(pid); if (cur !== null) { if (cpuPrev !== null) busy = actMod.busy(cpuPrev, cur); cpuPrev = cur; } }
      finally { sampling = false; }
    }
    sendAct();
  }, ALIVE_EVERY);
  aliveTimer.unref?.();
  // 反重力不往标准输出写过程：从它 HOME 里的 transcript.jsonl 读中途说明（remote/agy-progress.js），三处同一份。
  // Linux 沙箱里 HOME 是宿主上的 box.home；其余就是传给它的 HOME。发出去的事件照样过 runJob 的凭据过滤。
  progress = caps.progress === 'agy-watch' ? require('../remote/agy-progress.js').watch({
    homes: [box?.kind === 'bwrap' ? box.home : env.HOME || env.USERPROFILE], since: Date.now(), prompt,
    onSay: (text) => { out.msgs.push(text); out.msgs = out.msgs.slice(-20); emit({ kind: 'answer', text: answer(state).slice(-20000) }); },
    onStep: (steps) => { actMod.note(out.act ||= actMod.fresh(), steps, now()); pushAct.poke(); },
    onCmd: () => { out.cmds++; }, onActivity: touch }) : null;
  sendAct();
  let lastCmds = 0;
  const cmdTimer = progress && setInterval(() => {
    if (out.cmds !== lastCmds) { lastCmds = out.cmds; emit({ kind: 'log', text: '调用工具 ' + out.cmds + ' 次' }); }
  }, 30000);
  cmdTimer?.unref?.();
  let r;
  try {
  r = await launch(config.executors[spec.executor].bin, args, { cwd, env, signal, box, awake, lowerPriority: host.windows && config.lowerPriority === true,
    timeout: spec.timeouts.runMs, ownerJob: spec.budget && dir, activity: touch, onSpawn: (n) => { pid = n; }, drainLines: Boolean(spec.budget), line(line) {
      if (caps.output === 'text') return;
      const { sid, tok } = state, before = JSON.stringify(tok), cmds = out.cmds, count = out.msgs.length, acted = out.act?.v;
      parseLine(state, line, false, rememberError);
      if (out.act && out.act.v !== acted) { out.act.at = now(); pushAct.poke(); }
      if (sid !== state.sid) emit({ kind: 'sid', sid: state.sid });
      if (before !== JSON.stringify(state.tok)) emit({ kind: 'tok', tok: { ...state.tok } });
      if (!out.err && (out.msgs.length !== count || out.final)) emit({ kind: 'answer', text: answer(state).slice(-20000) });
      if (cmds !== out.cmds) emit({ kind: 'log', text: '调用工具 ' + out.cmds + ' 次' });
    } });
  } finally {
    progress?.stop(); if (cmdTimer) clearInterval(cmdTimer);
    clearInterval(aliveTimer); pushAct.stop(); sendAct(false);
  }
  const failure = r.code || out.err ? out.err || String(r.stderr || '') || '执行者退出码 ' + r.code : '';
  if (spec.budget && failure) {
    rememberError?.(r.stderr);
    throw Error(failure);
  }
  state.answer = caps.output === 'text' ? r.stdout.toString().trim() : answer(state);
  if (state.answer) emit({ kind: 'answer', text: state.answer.slice(-20000) });
  if (failure) throw Error(failure.slice(-1000));
  // 被拦后整轮作废：标准输出只剩开头那句说明，不能当完成（三处同一说法，见 agy-progress.js）
  if (progress?.denied) throw Error(require('../remote/agy-progress.js').DENIED_MSG);
  if (spec.mode === 'read' && !state.answer.trim()) throw Error('执行者没有给出回复');
  // 反重力有操作被它自己拒掉时整轮取消，退出码仍是 0、什么也不输出（11-30 实测没放开命令时问「星期几」就这样），不能当成「没有改动」算完成
  if (caps.output === 'text' && !state.answer.trim()) throw Error(caps.name + '没有给出回复：多半是有操作被它自己拒掉了，整轮被取消');
}
module.exports = { sealDeviceCode, deviceLogin, argsFor, run, execute, probe, probeModels, probeFreeModel, executorEnv };
