'use strict';
const { capsOf, dropGatewayEnv } = require('./executor-caps.js');
// Codex / 反重力的多账号 + 额度，三家（Claude / Codex）的用量统计。
//
// 账号约定（和 Claude 的 ~/.claude-名字 同一个思路，各账号凭证互不覆盖、可以同时开着）：
//   Codex   default = ~/.codex，其它 = ~/.codex-名字      （启动时设 CODEX_HOME）
//   反重力  default = 真实 HOME，其它 = ~/.agy-homes/名字  （agy 没有改配置目录的开关，只能换 HOME；
//           假 HOME 里把 .gitconfig / .ssh / .local / bin 等链回真实 HOME，MCP 配置也链回同一份）
// 「当前账号」存在 ~/.config/vpsc/<工具>-account：终端没指定账号时、协同分屏、Claude 调 Codex 的桥都用它。
//
// 额度：Codex 走它自己的 app-server（account/rateLimits/read），凭证由 Codex 自己管，我们不碰 token。
//       反重力：跑它自己的 `agy usage --json`（官方额度：按模型家族分组，每组一个 5 小时窗口 + 一个周窗口）。
//       令牌由 agy 自己续期（跑这一下顺带续上），我们不碰客户端密钥。
//       12-07 起不再用 cloudcode-pa 的 fetchAvailableModels：它按模型给的剩余比例一直是 1（default 号 Gemini 5 小时
//       已经用光时它照样报 100%），列表里也没有 gemini-4-carbon 这类新模型，自动挑号因此「额度查不到」。
// 统计：只读本机会话记录（Claude 的 projects/*.jsonl、Codex 的 sessions/rollout-*.jsonl），增量读，不联网。

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { spawn } = require('child_process');
const { writeText } = require('./jsonfile.js');
const { agyEnv } = require('./platform/account-cli.js');
const hostPlatform = require('./platform/index.js');

const TOOLS = new Set(['codex', 'agy']);
const QUOTA_MIN = 60e3, QUOTA_FORCE = 15e3;
const KEEP_MS = 31 * 864e5;          // 统计最多看 30 天
const AGY_LINKS = ['.gitconfig', '.ssh', '.local', 'bin', '.config', '.npm', '.cache', '.bashrc', '.profile', 'vps-console'];

// Claude 按 API 标价折算（美元 / 百万 token）：[输入, 输出, 缓存读]；缓存写 5 分钟 = 1.25×输入，1 小时 = 2×输入
// 只是估算：订阅账号实际不按这个扣钱。按模型名里的关键字匹配，先匹配到的为准
const PRICES = [
  [/fable-5-2|mythos-5-2/, 8, 40, 0.2], [/fable-5|mythos-5/, 10, 50, 1],
  [/opus-5-5/, 4, 20, 0.2], [/opus-5|opus-4-[5-9]/, 5, 25, 0.5], [/opus-4|opus-3/, 15, 75, 1.5],
  [/sonnet-5-5/, 2, 10, 0.1], [/sonnet-5/, 2, 10, 0.2], [/sonnet/, 3, 15, 0.3],
  [/haiku-5-5/, 0.1, 0.5, 0.01], [/haiku-4-5/, 1, 5, 0.1], [/haiku/, 0.8, 4, 0.08],
];
function claudeCost(r) {
  const p = PRICES.find(([re]) => re.test(r.model || ''));
  if (!p) return null;
  const [, i, o, cr] = p;
  return (r.in * i + r.out * o + r.cr * cr + r.cw5 * i * 1.25 + r.cw1 * i * 2) / 1e6;
}

// 反重力额度按家族共用（agy usage 的 groups：「Gemini Models」含 Neon / Carbon / Hydrogen / Orchestrator，「Claude and GPT models」）
const AGY_GROUPS = [[/claude|gpt|opus|sonnet/i, 'Claude / GPT'], [/gemini|orchestrator|neon|carbon|hydrogen|argon/i, 'Gemini']];
const groupForModel = (id) => (AGY_GROUPS.find(([re]) => re.test(id)) || [, '其他'])[1];
// 12-07 之前的分组名：节点还没换新版时上报的还是这些，收下不报错（挑号时对不上就当查不到）
const AGY_LEGACY_GROUPS = new Set(['Claude', 'Gemini Pro', 'Gemini Flash', 'GPT-OSS', '其他']);
// `agy usage --json` 的输出 → 额度数据；认不出返回 null
function parseAgyUsage(out) {
  const s = String(out || ''), i = s.indexOf('{');
  let j; try { j = JSON.parse(s.slice(i)); } catch { return null; }
  const list = j?.command?.data?.groups;
  if (i < 0 || !Array.isArray(list)) return null;
  const at = (t) => { const v = Date.parse(t); return v > 86400e3 ? v : null; }; // 没开始计的窗口报 1970-01-01
  const win = (b) => b && Number.isFinite(b.remaining_fraction) && { percent: Math.min(100, Math.max(0, Math.round((1 - b.remaining_fraction) * 100))), resetsAt: at(b.reset_time) };
  const groups = [];
  for (const g of list) {
    const bucket = (w) => (Array.isArray(g?.buckets) ? g.buckets : []).find((b) => b?.window === w);
    const five = win(bucket('5h')) || null, week = win(bucket('weekly')) || null;
    if (!five && !week) continue;
    const bind = [five, week].filter(Boolean).reduce((a, b) => (b.percent > a.percent ? b : a)); // 哪个窗口先卡住就按哪个算
    groups.push({ name: groupForModel(String(g.name || '')), percent: bind.percent, resetsAt: bind.resetsAt, five, week,
      models: String(g.description || '').replace(/^models within this group:\s*/i, '').slice(0, 200) });
  }
  if (!groups.length) return null;
  const worst = (k) => groups.map((g) => g[k]).filter(Boolean).reduce((a, b) => (!a || b.percent > a.percent ? b : a), null);
  const five = worst('five'), week = worst('week'), top = groups.reduce((a, b) => (b.percent > a.percent ? b : a));
  return { five_hour: five && { ...five, windowMins: 300 }, weekly: week && { ...week, windowMins: 7 * 1440 }, groups, plan: null, reached: top.percent >= 100 ? top.name : null };
}

module.exports = ai;
module.exports.groupForModel = groupForModel;
module.exports.AGY_LEGACY_GROUPS = AGY_LEGACY_GROUPS;
module.exports.parseAgyUsage = parseAgyUsage;
module.exports.claudeCost = claudeCost; // 成本月账也按这张价目估

function ai({ HOME, CONF_DIR, NAME_RE, listSlotNames, slotPaths, flow, busyChat, clearClaudeQuota, balanceRequest,
  loop = false, agyUsageCmd = null, spawn: spawnFn = spawn, platform = hostPlatform, features = require('./features.js').enabled(loop ? 'loop' : undefined), loginConsole = platform.loginConsole, accountProfileIssue = platform.accountProfileIssue, log = console.log, beat = () => {} }) {
  const { presets, readKey, storeDir } = require('./opencode-auth.js');
  const authStore = storeDir(HOME, loop && process.env.XDG_DATA_HOME);
  const providerKey = provider => readKey(authStore, provider);
  const balance = features.quotaProbe && require('./ai-balance.js')({ providerKey, request: balanceRequest });
  const providerCards = loop && features.loopProviders;
  const cli = tool => platform.accountExecutable(tool, HOME, CONF_DIR);
  const accountDedupe = features.accounts && require('./account-dedupe.js');
  const usageFiles = features.usageLocal && require('./codex-usage-files.js');
  const CODEX = path.join(HOME, '.local/bin/codex');
  const AGY = path.join(HOME, '.local/bin/agy');
  const AGY_HOMES = path.join(HOME, '.agy-homes');

  const fileProfiles = loop && platform.windows;
  const agyLoginFile = slot => fileProfiles ? platform.agyFile(HOME, slot)
    : require('./executor-caps.js').credentialPath('agy', homeOf('agy', slot));
  const unavailable = (tool, slot) => fileProfiles && capsOf(tool).accounts.homeEnv === 'profile-dir' && fs.existsSync(platform.agyMarker(homeOf(tool, slot)));
  const okTool = (t) => TOOLS.has(t);
  const okSlot = (s) => typeof s === 'string' && (s === 'default' || NAME_RE.test(s));
  function homeOf(tool, slot) {
    if (capsOf(tool).accounts.homeEnv === 'CODEX_HOME') return slot === 'default' ? path.join(HOME, '.codex') : path.join(HOME, '.codex-' + slot);
    if (capsOf(tool).accounts.homeEnv === 'CLAUDE_CONFIG_DIR') return slotPaths(slot).dir;
    return slot === 'default' ? HOME : path.join(AGY_HOMES, slot);
  }
  const curFile = (tool) => path.join(CONF_DIR, tool + '-account');
  function storedCurrent(tool) {
    try { return fs.readFileSync(curFile(tool), 'utf8').trim(); } catch { return ''; }
  }
  function current(tool) {
    const s = capsOf(tool).accounts.multiSlot && storedCurrent(tool);
    if (s && okSlot(s) && fs.existsSync(homeOf(tool, s))) return s;
    return 'default';
  }
  async function setCurrent(tool, slot) {
    if (!(okTool(tool) || capsOf(tool).accounts.homeEnv === 'CLAUDE_CONFIG_DIR' && listSlotNames().includes(slot)) || !okSlot(slot)) throw Object.assign(new Error('参数不对'), { status: 400 });
    await fsp.mkdir(CONF_DIR, { recursive: true });
    if (!fs.existsSync(homeOf(tool, slot))) throw Object.assign(new Error('没有这个账号'), { status: 404 });
    if (!writeText(curFile(tool), slot + '\n')) throw new Error('当前账号保存失败');
    return { ok: true, current: slot };
  }

  function slotNames(tool) {
    const names = ['default'];
    if (capsOf(tool).accounts.homeEnv === 'CODEX_HOME') {
      for (const e of fs.readdirSync(HOME, { withFileTypes: true })) {
        if (e.isDirectory() && e.name.startsWith('.codex-') && NAME_RE.test(e.name.slice(7))) names.push(e.name.slice(7));
      }
    } else {
      let es = []; try { es = fs.readdirSync(AGY_HOMES, { withFileTypes: true }); } catch { /* 还没有 */ }
      for (const e of es) if (e.isDirectory() && NAME_RE.test(e.name)) names.push(e.name);
    }
    return names;
  }
  async function info(tool, slot, importDefault = true) {
    const h = homeOf(tool, slot);
    let added = null; try { added = (await fsp.stat(h)).birthtimeMs || (await fsp.stat(h)).ctimeMs; } catch { /* 没有 */ }
    const out = { slot, dir: h.replace(HOME, '~'), added, loggedIn: false, email: null, plan: null };
    if (capsOf(tool).accounts.homeEnv === 'CODEX_HOME') {
      try {
        const j = JSON.parse(await fsp.readFile(path.join(h, 'auth.json'), 'utf8'));
        const c = accountDedupe ? accountDedupe.jwtClaims(j.tokens && j.tokens.id_token) : {};
        const a = c['https://api.openai.com/auth'] || {};
        out.loggedIn = Boolean((j.tokens && j.tokens.access_token) || j.OPENAI_API_KEY);
        out.email = c.email || null; out.plan = a.chatgpt_plan_type || (j.OPENAI_API_KEY ? 'API Key' : null);
      } catch { /* 没登录 */ }
    } else {
      if (importDefault && fileProfiles && slot === 'default') platform.importAgyDefault(HOME, CONF_DIR);
      if (unavailable(tool, slot)) return { ...out, issue: platform.agyUnsupported };
      try {
        const j = JSON.parse(await fsp.readFile(agyLoginFile(slot), 'utf8'));
        if (fileProfiles) out.loggedIn = Boolean(j.token?.access_token || j.token?.refresh_token);
        else { out.loggedIn = Boolean(j.token); out.email = j.id_token_email || null; out.plan = j.auth_method || null; }
      } catch { /* 没登录 */ }
      if (slot === 'default') out.dir = '~（真实主目录）';
    }
    if (fileProfiles && capsOf(tool).accounts.homeEnv === 'profile-dir' && slot === 'default' && !out.loggedIn) out.issue = 'default 号还没登录';
    return out;
  }
  async function list(tool, importDefault = true) {
    const [names, cur] = await Promise.all([slotNames(tool), current(tool)]);
    const accounts = await Promise.all(names.map((n) => info(tool, n, importDefault)));
    for (const a of accounts) a.current = a.slot === cur;
    let installed = true; try { await fsp.access(loop ? cli(tool) : tool === 'codex' ? CODEX : AGY, fs.constants.X_OK); } catch { installed = false; }
    const notice = loop && accountProfileIssue(tool);
    return { tool, installed, current: cur, accounts, ...(fileProfiles && capsOf(tool).accounts.homeEnv === 'profile-dir' && { fileProfiles: true }), ...(notice && { notice }) };
  }

  async function create(tool, name) {
    if (!okTool(tool) || !NAME_RE.test(name || '') || name === 'default') throw Object.assign(new Error('账号名只能用字母、数字、- 和 _'), { status: 400 });
    const notice = loop && accountProfileIssue(tool);
    if (notice) throw Object.assign(Error(notice), { status: 501 });
    const h = homeOf(tool, name);
    if (fs.existsSync(h)) throw Object.assign(new Error('这个名字已经有了'), { status: 409 });
    if (loop) {
      if (capsOf(tool).accounts.homeEnv === 'profile-dir') {
        await fsp.mkdir(AGY_HOMES, { recursive: true, mode: 0o700 });
        if (!fs.lstatSync(AGY_HOMES).isDirectory()) throw Error('账号根目录不能是链接');
      }
      await fsp.mkdir(h, { mode: 0o700 });
      platform.privateDir(h);
      if (fileProfiles && capsOf(tool).accounts.homeEnv === 'profile-dir') platform.linkAgyHome(HOME, h);
      return { ok: true, slot: name };
    }
    if (capsOf(tool).accounts.homeEnv === 'CODEX_HOME') {
      await fsp.mkdir(h, { recursive: true, mode: 0o700 });
      // 沿用默认账号的偏好设置（模型、审批方式、MCP），登录信息不复制
      try { await fsp.copyFile(path.join(HOME, '.codex/config.toml'), path.join(h, 'config.toml')); } catch { /* 默认账号没有配置 */ }
    } else {
      await fsp.mkdir(path.join(h, '.gemini/config'), { recursive: true, mode: 0o700 });
      for (const n of AGY_LINKS) {
        if (fs.existsSync(path.join(HOME, n))) await fsp.symlink(path.join(HOME, n), path.join(h, n)).catch(() => {});
      }
      // MCP 配置共用一份：协同卡片里「反重力能叫 Codex」开一次，所有反重力账号都生效
      const mcp = path.join(HOME, '.gemini/config/mcp_config.json');
      if (!fs.existsSync(mcp)) {
        await fsp.mkdir(path.dirname(mcp), { recursive: true });
        // 建目录期间另一账号或插件页可能已写好配置，只允许首次创建。
        try { platform.privateWrite(mcp, '{"mcpServers":{}}\n', { exclusive: true }); }
        catch (e) { if (e.code !== 'EEXIST' || !fs.statSync(mcp).isFile()) throw e; }
      }
      await fsp.symlink(mcp, path.join(h, '.gemini/config/mcp_config.json')).catch(() => {});
    }
    return { ok: true, slot: name };
  }

  // ------------------------------------------------------------ 额度
  const qCache = new Map(), quotaGeneration = new Map();
  function codexRpc(home) {
    return new Promise((resolve) => {
      const bin = loop ? cli('codex') : CODEX;
      if (!bin) return resolve({ error: '本机找不到 Codex，请在节点设置中选择程序' });
      const [exe, args] = platform.accountCommand(bin, ['app-server']);
      const env = dropGatewayEnv({ ...process.env }, true);
      env.CODEX_HOME = home;
      const p = spawnFn(exe, args, { stdio: ['pipe', 'pipe', 'ignore'], env, windowsHide: true }); // 回环在 Windows 上查额度时不弹控制台窗口
      const got = {}; let buf = '';
      // Windows 上经 codex.cmd 起时 p 是 cmd.exe，只杀它会把 app-server 留成残留进程：整树结束
      const done = (err) => { clearTimeout(timer); try { if (platform.processGroup === false && p.pid) platform.killTree(p.pid); else p.kill(); } catch { /* 已退出 */ } resolve(err ? { error: err } : got); };
      // 本机（回环）上 app-server 要先刷新模型清单，国内网络常超时，额度结果 12-05 实测要 30–60 秒才回来
      const timer = setTimeout(() => done('timeout'), loop ? 75e3 : 20e3);
      p.on('error', (e) => done(String(e.message || e)));
      p.on('exit', () => done(got[2] || got[3] ? null : 'exited'));
      p.stdin.on('error', () => done('无法连接 Codex'));
      p.stdout.on('data', (d) => {
        buf += d; let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i); buf = buf.slice(i + 1);
          let j; try { j = JSON.parse(line); } catch { continue; }
          if (j.id === 2 || j.id === 3) { got[j.id] = j.error ? { error: j.error.message || 'error' } : j.result; if (got[2] && got[3]) done(null); }
        }
      });
      const w = (o) => p.stdin.write(JSON.stringify(o) + '\n');
      w({ id: 1, method: 'initialize', params: { clientInfo: { name: 'vps-console', version: '1' } } });
      w({ method: 'initialized' });
      w({ id: 2, method: 'account/rateLimits/read' }); // guard:ok 是接口方法名 account/rateLimits/read，不是认文案的正则
      w({ id: 3, method: 'account/read', params: {} });
    });
  }
  const win = (w) => w && { percent: w.usedPercent, windowMins: w.windowDurationMins, resetsAt: w.resetsAt ? w.resetsAt * 1000 : null };
  // 反重力额度：跑 `agy usage --json`（账号环境和派单时一样：Linux 换 HOME，Windows 换 USERPROFILE + 文件令牌）
  const AGY_API = 'https://cloudcode-pa.googleapis.com/v1internal:';
  const agyProj = new Map();
  function agyUsage(slot) {
    return new Promise((resolve) => {
      const bin = loop ? cli('agy') : AGY;
      if (!bin) return resolve({ error: '本机找不到反重力，请在节点设置中选择程序' });
      const [exe, args] = platform.accountCommand(bin, ['usage', '--json']);
      const env = agyEnv({ ...process.env }, homeOf('agy', slot), { windows: !!platform.windows });
      let p, out = '', over = false;
      const done = (error) => {
        if (over) return; over = true; clearTimeout(timer);
        try { if (platform.processGroup === false && p?.pid) platform.killTree(p.pid); else p?.kill(); } catch { /* 已退出 */ }
        resolve(error ? { error } : { out });
      };
      const timer = setTimeout(() => done('timeout'), loop ? 60e3 : 30e3);
      try { p = spawn(exe, args, { cwd: require('os').tmpdir(), stdio: ['ignore', 'pipe', 'ignore'], env, windowsHide: true }); }
      catch (e) { return done(String(e.message || e)); }
      p.on('error', (e) => done(String(e.message || e)));
      p.stdout.on('data', (d) => { out += d; if (out.length > 256e3) done('输出太长'); });
      p.on('close', () => done(null));
    });
  }
  // 订阅档位（只显示用）：loadCodeAssist，拿不到就不显示；agy usage 刚续过令牌
  async function agyTier(slot, cacheable) {
    if (agyProj.has(slot + ':tier')) return agyProj.get(slot + ':tier');
    let tok; try { tok = JSON.parse(await fsp.readFile(agyLoginFile(slot), 'utf8')).token; } catch { return null; }
    if (!tok?.access_token) return null;
    const ac = new AbortController(), t = setTimeout(() => ac.abort(), 10e3);
    try {
      const r = await fetch(AGY_API + 'loadCodeAssist', { method: 'POST', signal: ac.signal,
        headers: { authorization: 'Bearer ' + tok.access_token, 'content-type': 'application/json', 'user-agent': 'antigravity' },
        body: JSON.stringify({ metadata: { ideType: 'ANTIGRAVITY', platform: 'PLATFORM_UNSPECIFIED', pluginType: 'GEMINI' } }) });
      if (!r.ok) return null;
      const j = await r.json(), tier = (j.currentTier && (j.currentTier.name || j.currentTier.id)) || null;
      if (cacheable()) agyProj.set(slot + ':tier', tier);
      return tier;
    } catch { return null; } finally { clearTimeout(t); }
  }
  async function agyQuota(slot, now) {
    const r = await (agyUsageCmd ? agyUsageCmd(slot, homeOf('agy', slot)) : agyUsage(slot)); // 测试可注入
    if (r.error) return { at: now, error: 'query_failed', detail: r.error === 'timeout' ? '超时' : fileProfiles ? '反重力额度查询失败' : r.error };
    const data = parseAgyUsage(r.out);
    if (!data) {
      if (/not (logged|signed) in|log ?in|authenticat|unauthori[sz]ed|\b401\b/i.test(r.out)) return { at: now, error: 'token_expired' };
      return { at: now, error: 'query_failed', detail: '接口没有返回额度' };
    }
    delete data.plan; // 解析器的 null 是占位。缓存里缺这个字段，才表示还没查过名称。
    return { at: now, data };
  }

  // 同一个号同一时刻只跑一个查询（12-15 实测挑号、账号页轮询、结束测量同时起了 2–4 个 agy usage）。
  // 后到的调用方共用已在跑的那次，结果标 shared：读数是对方开查那一刻（at）的，测量用量时不能当成「结束之后」的读数。
  const qRunning = new Map();
  // stale：挑号可接受的缓存年龄。缓存超过常规时限但没超过它时，先拿缓存回去、后台重查（查失败的缓存不这样用）。
  async function quota(tool, slot, force, importDefault = true, { includePlan = true, stale = 0 } = {}) {
    if (!okTool(tool) || !okSlot(slot)) throw Object.assign(new Error('参数不对'), { status: 400 });
    const viaAgy = tool === 'agy';
    const notice = loop && accountProfileIssue(tool);
    if (notice) return { at: Date.now(), error: 'unsupported', detail: notice };
    if (unavailable(tool, slot)) return { at: Date.now(), error: 'unsupported', detail: platform.agyUnsupported };
    const key = tool + ':' + slot, now = Date.now(), c = qCache.get(key);
    const generation = quotaGeneration.get(key), cacheable = () => quotaGeneration.get(key) === generation;
    // 挑号、记用量只需额度。先缓存窗口，账号页读到这份缓存时再补订阅名称。
    async function withPlan(q) {
      if (!viaAgy || !includePlan || !q.data || Object.hasOwn(q.data, 'plan')) return q;
      const out = { ...q, data: { ...q.data, plan: await agyTier(slot, cacheable) } };
      if (cacheable() && qCache.get(key) === q) qCache.set(key, out);
      return out;
    }
    if (c && now - c.at < (force ? QUOTA_FORCE : QUOTA_MIN)) return { ...await withPlan(c), cached: true };
    const running = qRunning.get(key);
    const joinable = Boolean(running) && running.generation === generation;
    if (stale && c?.data && !c.error && now - c.at < stale) {
      if (!joinable) startQuery(tool, slot, viaAgy, importDefault, key, generation, cacheable).catch(() => { /* 后台重查失败：下次照常查 */ });
      return { ...await withPlan(c), cached: true };
    }
    if (joinable) return { ...await withPlan(await running.promise), shared: true };
    return withPlan(await startQuery(tool, slot, viaAgy, importDefault, key, generation, cacheable));
  }
  function startQuery(tool, slot, viaAgy, importDefault, key, generation, cacheable) {
    const entry = { generation, promise: queryQuota(tool, slot, viaAgy, importDefault, cacheable) };
    qRunning.set(key, entry);
    entry.promise.finally(() => { if (qRunning.get(key) === entry) qRunning.delete(key); }).catch(() => {});
    return entry.promise;
  }
  async function queryQuota(tool, slot, viaAgy, importDefault, cacheable) {
    const key = tool + ':' + slot, now = Date.now();
    let out;
    if (viaAgy) {
      const i = await info('agy', slot, importDefault);
      out = i.loggedIn ? await agyQuota(slot, now) : { at: now, error: 'not_logged_in' };
    } else {
      const i = await info('codex', slot);
      if (!i.loggedIn) out = { at: now, error: 'not_logged_in' };
      else {
        const r = await codexRpc(homeOf('codex', slot));
        const rl = r[2] && r[2].rateLimits;
        if (r.error || !rl) out = { at: now, error: 'query_failed', detail: r.error || (r[2] && r[2].error) || '' };
        else {
          const acc = (r[3] && r[3].account) || {};
          out = {
            at: now,
            data: {
              five_hour: win(rl.primary), weekly: win(rl.secondary),
              plan: rl.planType || acc.planType || null, email: acc.email || null,
              credits: rl.credits || null, reached: rl.rateLimitReachedType || null,
            },
          };
        }
      }
    }
    if (loop && out.error === 'query_failed' && tool === 'codex') out.detail = '请检查本机 Codex 的登录状态和程序路径';
    if (cacheable() && (slot === 'default' || fs.existsSync(homeOf(tool, slot)))) qCache.set(key, out);
    return out;
  }

  // ------------------------------------------------------------ 统计（增量读）
  const files = new Map(); // 绝对路径 -> { off, recs: Map(key -> rec), ctx }
  const readLocks = new Map(); // 按文件路径串行，避免并发重复读取同一增量段
  const lockKeyOf = (file) => {
    const r = path.resolve(String(file));
    return process.platform === 'win32' ? r.toLowerCase() : r;
  };
  function withReadLock(file, fn) {
    const key = lockKeyOf(file);
    const prev = readLocks.get(key) || Promise.resolve();
    const next = prev.then(fn);
    const tail = next.catch(() => { /* 上一次读取失败不阻塞后续调用，避免未处理拒绝 */ }).finally(() => {
      if (readLocks.get(key) === tail) readLocks.delete(key);
    });
    readLocks.set(key, tail);
    return next;
  }
  async function walk(dir, re, out, depth = 0) {
    let es; try { es = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of es) {
      const p = path.join(dir, e.name);
      if (e.isDirectory() && depth < 6) await walk(p, re, out, depth + 1);
      else if (e.isFile() && re.test(e.name)) out.push(p);
    }
  }
  async function readNew(file, onLine) {
    return withReadLock(file, async () => {
      const st = await fsp.stat(file);
      let f = files.get(file);
      if (!f || st.size < f.off) { f = { off: 0, recs: new Map(), ctx: {} }; files.set(file, f); }
      if (st.size === f.off) return f;
      const fh = await fsp.open(file, 'r');
      try {
        const len = Math.min(st.size - f.off, 64 << 20);
        const b = Buffer.alloc(len);
        await fh.read(b, 0, len, f.off);
        const last = b.lastIndexOf(10);
        if (last < 0) return f;
        for (const line of b.subarray(0, last).toString('utf8').split('\n')) {
          if (!line) continue;
          let o; try { o = JSON.parse(line); } catch { continue; }
          onLine(o, f);
        }
        f.off += last + 1;
      } finally { await fh.close(); }
      return f;
    });
  }
  async function claudeRecs() {
    const out = [];
    for (const slot of await listSlotNames()) {
      const list = []; await walk(path.join(slotPaths(slot).dir, 'projects'), /\.jsonl$/, list);
      for (const file of list) {
        let st; try { st = await fsp.stat(file); } catch { continue; }
        if (Date.now() - st.mtimeMs > KEEP_MS) continue;
        const f = await readNew(file, (o, f) => {
          const m = o.message;
          if (o.type !== 'assistant' || !m || !m.usage || !m.model || m.model === '<synthetic>') return;
          const u = m.usage, cc = u.cache_creation || {};
          const cw1 = cc.ephemeral_1h_input_tokens || 0;
          // 同一条回复按内容块会写好几行、用量相同：按消息 ID 去重，留最后一行
          f.recs.set((m.id || '') + (o.requestId || o.uuid), {
            t: Date.parse(o.timestamp), slot, model: m.model, proj: o.cwd ? path.basename(o.cwd) : '',
            in: u.input_tokens || 0, out: u.output_tokens || 0, cr: u.cache_read_input_tokens || 0,
            cw1, cw5: Math.max(0, (u.cache_creation_input_tokens || 0) - cw1),
          });
        }).catch(() => null);
        if (f) for (const r of f.recs.values()) out.push(r);
      }
    }
    return out;
  }
  async function codexRecs() {
    const out = [];
    // 工作流的 Codex 在每单自己的家目录里跑，会话记录不在 ~/.codex*：归档 + 正在跑的单也一起读（见 codex-usage-files.js）
    const dirs = (await slotNames('codex')).map((slot) => ({ dir: path.join(homeOf('codex', slot), 'sessions'), slot }))
      .concat(await usageFiles.roots(HOME, CONF_DIR));
    for (const { dir, slot } of dirs) {
      const list = []; await walk(dir, /^rollout-.*\.jsonl$/, list);
      for (const file of list) {
        let st; try { st = await fsp.stat(file); } catch { continue; }
        if (Date.now() - st.mtimeMs > KEEP_MS) continue;
        const f = await readNew(file, (o, f) => {
          const p = o.payload || {};
          if (o.type === 'session_meta' || o.type === 'turn_context') { if (p.model) f.ctx.model = p.model; if (p.cwd) f.ctx.cwd = p.cwd; return; }
          if (o.type !== 'event_msg' || p.type !== 'token_count' || !p.info) return;
          const tot = p.info.total_token_usage && p.info.total_token_usage.total_tokens;
          if (tot === f.ctx.lastTot) return; // 只刷新额度的重复事件
          f.ctx.lastTot = tot;
          const u = p.info.last_token_usage || {};
          const cached = u.cached_input_tokens || 0;
          f.recs.set(f.recs.size, {
            t: Date.parse(o.timestamp), slot, model: f.ctx.model || 'codex', proj: f.ctx.cwd ? path.basename(f.ctx.cwd) : '',
            in: Math.max(0, (u.input_tokens || 0) - cached), out: u.output_tokens || 0, cr: cached, cw1: 0, cw5: u.cache_write_input_tokens || 0,
          });
        }).catch(() => null);
        if (f) for (const r of f.recs.values()) out.push(r);
      }
    }
    return out;
  }

  // range：today | 7d | 30d；tzo：浏览器所在时区比 UTC 快多少分钟（中国 = 480），按用户的本地日期分桶
  async function stats(tool, range, slot, tzo) {
    if (tool !== 'claude' && tool !== 'codex') throw Object.assign(new Error('这个工具没有本地用量记录'), { status: 400 });
    const off = (Number.isFinite(tzo) ? Math.max(-840, Math.min(840, tzo)) : 0) * 60e3;
    const now = Date.now();
    const dayStart = Math.floor((now + off) / 864e5) * 864e5 - off; // 用户本地今天 0 点
    const days = range === '30d' ? 30 : range === '7d' ? 7 : 1;
    const from = dayStart - (days - 1) * 864e5;
    const step = days === 1 ? 36e5 : 864e5;
    const n = days === 1 ? 24 : days;

    let recs = tool === 'claude' ? await claudeRecs() : await codexRecs();
    recs = recs.filter((r) => r.t >= from && r.t <= now + 60e3);
    const slots = [...new Set(recs.map((r) => r.slot))];
    if (slot && slot !== 'all') recs = recs.filter((r) => r.slot === slot);

    const buckets = Array.from({ length: n }, (_, i) => ({ t: from + i * step, tokens: 0, cost: 0, req: 0 }));
    const models = new Map();
    const k = { cost: 0, costKnown: false, req: recs.length, tokens: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    for (const r of recs) {
      const tok = r.in + r.out + r.cr + r.cw1 + r.cw5;
      const cost = tool === 'claude' ? claudeCost(r) : null;
      r.cost = cost; r.tok = tok;
      k.tokens += tok; k.input += r.in; k.output += r.out; k.cacheRead += r.cr; k.cacheWrite += r.cw1 + r.cw5;
      if (cost != null) { k.cost += cost; k.costKnown = true; }
      const b = buckets[Math.floor((r.t - from) / step)];
      if (b) { b.tokens += tok; b.req++; if (cost != null) b.cost += cost; }
      const m = models.get(r.model) || { model: r.model, req: 0, tokens: 0, cost: 0 };
      m.req++; m.tokens += tok; if (cost != null) m.cost += cost; models.set(r.model, m);
    }
    const inAll = k.input + k.cacheRead + k.cacheWrite;
    k.cacheHit = inAll ? k.cacheRead / inAll : null;
    const log = recs.sort((a, b) => b.t - a.t).slice(0, 200)
      .map((r) => ({ t: r.t, slot: r.slot, proj: r.proj, model: r.model, cost: r.cost, in: r.in, out: r.out, cr: r.cr, cw: r.cw1 + r.cw5 }));
    return { tool, range: days === 1 ? 'today' : range, step, from, kpi: k, buckets, models: [...models.values()].sort((a, b) => b.tokens - a.tokens), slots, log };
  }

  const dedupe = features.accounts && accountDedupe.service({ HOME, CONF_DIR, NAME_RE, localProfiles: loop,
    ...(loop && { reapBeforeRemove: platform.canReap || platform.windows, procs: (dir, tool) => platform.accountProcess(tool, cli(tool), dir),
      ...(platform.windows && { reapDir: (tool, dir) => platform.reapAccount(tool, cli(tool), dir) }) }), homeOf, slotPaths, current, log, beat,
    unavailable,
    names: (tool) => capsOf(tool).accounts.homeEnv === 'CLAUDE_CONFIG_DIR' ? listSlotNames() : slotNames(tool),
    busy: (tool, slot) => flow?.accountInUse(tool, slot) || (capsOf(tool).roles.includes('master') && busyChat?.(slot, tool)),
    clear(tool, slot) {
      const key = tool + ':' + slot;
      qCache.delete(key);
      quotaGeneration.set(key, Symbol());
      if (tool === 'agy') { agyProj.delete(slot); agyProj.delete(slot + ':tier'); }
      if (tool === 'claude') clearClaudeQuota?.(slot);
      else if (storedCurrent(tool) === slot && !writeText(curFile(tool), 'default\n')) throw new Error('当前账号重置失败');
      flow?.clearAccount(tool, slot);
    },
  });

  const logins = new Map();
  function reap(b) {
    if (loop && !platform.windows) platform.checkAccountProcesses();
    return dedupe.reap(b);
  }
  function removeAccount(b) {
    if (loop) {
      if (logins.get(b.id)?.running) throw Object.assign(Error('请先关闭该账号的登录窗口'), { status: 409 });
      if (platform.canReap) platform.checkAccountProcesses();
    }
    return dedupe.remove(b);
  }
  async function handle(p, M, q, body) {
    if (loop && p === '/ai/login' && M === 'POST') {
      const { tool, slot = 'default' } = await body();
      const caps = capsOf(tool);
      if (!caps.nodeAdapter || !okSlot(slot) ||
          (!caps.accounts.multiSlot && slot !== 'default')) return [400, { error: '登录参数无效' }];
      const notice = accountProfileIssue(tool);
      if (notice && slot !== 'default') return [501, { error: notice }];
      const dir = !caps.accounts.multiSlot ? HOME : homeOf(tool, slot);
      if (caps.accounts.homeEnv === 'CLAUDE_CONFIG_DIR' && !listSlotNames().includes(slot)) return [404, { error: '没有这个账号' }];
      if (slot === 'default' && !fs.existsSync(dir)) platform.privateDir(dir);
      if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return [404, { error: '账号目录无效' }];
      if (fileProfiles && caps.accounts.homeEnv === 'profile-dir') {
        if (slot === 'default') platform.importAgyDefault(HOME, CONF_DIR);
        else if (!fs.lstatSync(AGY_HOMES).isDirectory()) return [409, { error: '账号根目录不能是链接' }];
      }
      const key = tool + ':' + slot;
      if (logins.get(key)?.running) return [409, { error: '该账号的登录窗口已打开' }];
      let loginProxy = '', explicitSlotProxy = '';
      try {
        const nc = require('../local/node-config.js');
        const cfg = nc.read(CONF_DIR);
        explicitSlotProxy = nc.hasSlotProxy(cfg, tool, slot);
        loginProxy = nc.executorProxy(cfg, tool, slot);
      } catch { /* 纯远端部署或无 node.json 时沿用系统环境 */ }
      if (explicitSlotProxy) {
        let check;
        try { check = require('../local/slot-proxy.js').assertProxyReady; } catch { /* 无本机模块时跳过 */ }
        if (check) {
          try { await check(explicitSlotProxy, { slot }); }
          catch (e) { return [503, { error: e.message }]; }
        }
      }
      const state = { running: true };
      logins.set(key, state);
      Promise.resolve().then(() => (loginProxy ? loginConsole(tool, dir, cli(tool), undefined, { proxy: loginProxy }) : loginConsole(tool, dir, cli(tool)))).then(async () => {
        if (fileProfiles && caps.accounts.homeEnv === 'profile-dir') {
          qCache.delete(key); quotaGeneration.set(key, Symbol());
          agyProj.delete(slot); agyProj.delete(slot + ':tier');
          const marker = platform.agyMarker(dir);
          // 默认号：官方窗口把登录存进系统凭据，登完再导入一次（启动时那次可能早于登录）；旧的「不支持」标记也作废
          if (slot === 'default') { fs.rmSync(marker, { force: true }); platform.importAgyDefault?.(HOME, CONF_DIR, undefined, undefined, { again: true }); }
          let valid = false;
          try { valid = fs.lstatSync(agyLoginFile(slot)).isFile(); } catch { /* 登录窗口退出后仍没有槽位文件。 */ }
          if (!valid && slot === 'default') {
            // 默认号读不到登录不代表版本不支持，不写停用标记（写了以后再登也导入不了）
            state.error = '没读到反重力的登录：在弹出的窗口里登录完成、看到成功提示后再关掉它，然后再点一次「登录」。';
            log('反重力默认号登录后没读到凭据'); beat('agy-login', false, '反重力默认号登录后没读到凭据');
            return;
          }
          if (!valid) {
            state.error = platform.agyUnsupported;
            const note = '反重力槽位 ' + slot + '：' + platform.agyUnsupported;
            log(note);
            beat('agy-login', false, note);
            if (!writeText(marker, '1')) throw Error('无法保存账号状态');
            writeText(path.join(CONF_DIR, 'node-check'), String(Date.now()));
            return;
          }
          fs.rmSync(marker, { force: true });
        }
        state.ok = true;
        writeText(path.join(CONF_DIR, 'node-check'), String(Date.now()));
        if (fileProfiles && caps.accounts.homeEnv === 'profile-dir') state.note = '直接打开的反重力和回环各自续期，互不影响。';
        else if (caps.accounts.multiSlot) {
          try { await reap({ tool, slot }); }
          catch (e) { state.note = e.status === 501 ? e.message : '登录成功，未能清理残留进程'; }
        }
      }).catch(() => { state.error ||= '无法完成官方 CLI 登录，请检查节点设置中的程序路径'; })
        .finally(() => { state.running = false; });
      return [200, { ok: true }];
    }
    if (loop && p === '/ai/login' && M === 'GET') return [200, logins.get(q.get('tool') + ':' + q.get('slot')) || { running: false }];

    if (p === '/ai/duplicates' && M === 'GET') return [200, dedupe.preview(q.get('tool'))];
    if (providerCards && features.accounts && p === '/ai/accounts' && M === 'GET' && q.get('tool') === 'opencode') {
      const providers = await Promise.all(Object.entries(presets).map(async ([provider, models]) => {
        const key = providerKey(provider);
        return { provider, loggedIn: Boolean(key), defaultModel: models[0], models,
          balance: balance ? await balance(provider, q.get('fresh') === '1', key) : null };
      }));
      return [200, { providers }];
    }
    if (p === '/ai/accounts' && M === 'GET') { const t = q.get('tool'); if (!okTool(t)) return [400, { error: 'bad tool' }]; return [200, await list(t)]; }
    if (p === '/ai/accounts' && M === 'POST') { const b = await body(); return [200, await create(b.tool, b.name)]; }
    if (p === '/ai/current' && M === 'POST') { const b = await body(); return [200, await setCurrent(b.tool, b.slot)]; }
    // 登录终端登录成功后调用（account-reap.js）：关掉这个号还挂着的进程
    if (p === '/ai/account-reap' && M === 'POST') {
      const b = await body();
      try { return [200, await reap({ tool: b.tool, slot: b.slot })]; }
      catch (e) { return [e.status || 500, { error: e.status ? e.message : '清理账号进程失败' }]; }
    }
    if (p === '/ai/balance' && M === 'GET' && balance) {
      const provider = q.get('provider');
      if (!Object.hasOwn(presets, provider) || (!providerCards && provider !== 'deepseek')) return [400, { error: 'unsupported_provider' }];
      return [200, await balance(provider, q.get('fresh') === '1')];
    }
    if (p === '/ai/quota' && M === 'GET') return [200, await quota(q.get('tool'), q.get('slot') || 'default', q.get('force') === '1')];
    if (p === '/ai/stats' && M === 'GET') return [200, await stats(q.get('tool'), q.get('range') || 'today', q.get('slot') || 'all', Number(q.get('tzo')))];
    return null;
  }
  // 挑号用：重复添加的号 → 留下的那个号（同一份额度，挑号时只算一个）
  function duplicateMap(tool) {
    try { return Object.fromEntries(dedupe.preview(tool).accounts.filter((a) => a.duplicateOf).map((a) => [a.slot, a.duplicateOf])); } catch { return {}; }
  }
  return { handle, current, homeOf, list, quota, groupForModel, duplicateMap, removeAccount, cleanAccountTrash: dedupe?.clean, _t: { readNew, codexRpc } };
};
