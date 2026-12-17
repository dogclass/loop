'use strict';
// ============================================================================
// agent 的运维接口：概览补充信息 / 组件更新 / 环境监测 / 远程维护 / MCP 注册 / 聊天记录索引
// 由 agent.js 引入：require('./ops.js')({ run, HOME, wb, NAME_RE, slotPaths })
// ============================================================================
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const { realInside } = require('./workbench.js');
const { spawn } = require('child_process');

module.exports = function ops({ run, HOME, wb, NAME_RE, slotPaths, claudeVersion, listSlotNames }) {
  const APP = path.join(HOME, 'vps-console');
  const N22 = path.join(APP, 'node22', 'bin');
  const AGY = path.join(HOME, '.local/bin/agy');
  const CODEX = path.join(HOME, '.local/bin/codex');
  const LOG_DIR = path.join(HOME, '.cache', 'vpsc');
  const sh = (cmd, opts) => run('bash', ['-c', cmd], opts);
  const pkgVer = async (p) => { try { return JSON.parse(await fsp.readFile(p, 'utf8')).version; } catch { return null; } };
  const firstVer = (s) => (String(s).match(/\d+\.\d+\.\d+/) || [null])[0];
  const cache = new Map();
  async function cached(key, ms, fn) {
    const c = cache.get(key);
    if (c && Date.now() - c.at < ms) return c.v;
    const v = await fn();
    cache.set(key, { at: Date.now(), v });
    return v;
  }

  // ---------------------------------------------------------------- 组件
  const COMPS = {
    claude: {
      label: 'Claude Code', npm: '@anthropic-ai/claude-code',
      ver: claudeVersion, // 不执行 claude（见 agent.js 的 claudeVersion）
      cmd: 'claude update',
      note: '官方原生安装版，用它自带的 claude update 升级；正在跑的会话不受影响，新开的会话用新版',
    },
    cloudcli: {
      label: '工作台（CloudCLI）', npm: '@cloudcli-ai/cloudcli',
      ver: () => pkgVer(path.join(APP, 'cloudcli/lib/node_modules/@cloudcli-ai/cloudcli/package.json')),
      cmd: `PATH="${N22}:$PATH" npm install -g --prefix "${APP}/cloudcli" @cloudcli-ai/cloudcli@latest --no-fund --no-audit`,
      note: '升级后如果工作台开着会自动重启，页面点一下「刷新」',
    },
    codex: {
      label: 'Codex CLI', npm: '@openai/codex',
      ver: () => pkgVer(path.join(APP, 'codex/lib/node_modules/@openai/codex/package.json')),
      cmd: `PATH="${N22}:$PATH" npm install -g --prefix "${APP}/codex" @openai/codex@latest --no-fund --no-audit`,
      note: '工作台里连接 OpenAI Codex 用的命令行',
    },
    agy: {
      label: 'Antigravity CLI（反重力）',
      ver: async () => (fs.existsSync(AGY) ? firstVer((await run(AGY, ['--version'])).stdout) : null),
      latest: async () => {
        const arch = os.arch() === 'arm64' ? 'arm64' : 'amd64';
        const r = await fetch(`https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/linux_${arch}.json`, { signal: AbortSignal.timeout(15e3) });
        return (await r.json()).version || null;
      },
      // 没装走官方安装脚本（自己核 sha512，装到 ~/.local/bin）；装了用它自带的 agy update
      cmd: `if [ -x "${AGY}" ]; then "${AGY}" update; else curl -fsSL https://antigravity.google/cli/install.sh | bash; fi`,
      note: 'Google 的终端编程 agent；第一次要在终端里运行 agy 登录（SSH 下会给一个链接，本机浏览器打开登录后把验证码贴回来）',
    },
    node22: {
      label: 'Node.js 22（工作台运行环境）',
      ver: async () => firstVer((await run(path.join(N22, 'node'), ['--version'])).stdout),
      latest: async () => {
        const r = await fetch('https://nodejs.org/dist/index.json', { signal: AbortSignal.timeout(15e3) });
        const v = (await r.json()).find((x) => x.version.startsWith('v22.') && x.lts);
        return v ? v.version.slice(1) : null;
      },
      note: '只给工作台用，系统自带的 Node 不动；要升级就删掉 ~/vps-console/node22 后运行 部署到VPS.cmd',
    },
  };
  const jobs = {}; // name -> { at, done, code, log }
  async function latestOf(c) {
    if (c.latest) return c.latest();
    const r = await fetch(`https://registry.npmjs.org/${c.npm}/latest`, { signal: AbortSignal.timeout(15e3) });
    return (await r.json()).version || null;
  }
  async function components(force) {
    if (force) for (const k of Object.keys(COMPS)) cache.delete('latest:' + k);
    const list = await Promise.all(Object.entries(COMPS).map(async ([name, c]) => {
      const [cur, latest] = await Promise.all([
        c.ver().catch(() => null),
        cached('latest:' + name, 3600e3, () => latestOf(c)).catch(() => null),
      ]);
      const j = jobs[name];
      return {
        name, label: c.label, note: c.note, current: cur, latest, canUpdate: Boolean(c.cmd),
        outdated: Boolean(cur && latest && cur !== latest && cmpVer(latest, cur) > 0),
        job: j ? { at: j.at, done: j.done, code: j.code, log: tail(j.log) } : null,
      };
    }));
    const st = await fsp.stat(path.join(APP, 'agent.js')).catch(() => null);
    return { list, agentDeployedAt: st ? st.mtimeMs : null };
  }
  function cmpVer(a, b) {
    const pa = a.split('.').map(Number); const pb = b.split('.').map(Number);
    for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
    return 0;
  }
  const tail = (s) => String(s || '').split('\n').filter(Boolean).slice(-12).join('\n');
  // 后台跑一条命令，日志留在内存里给网页看；同名任务同一时间只跑一个
  function startJob(name, cmd, after) {
    if (jobs[name] && !jobs[name].done) throw new Error('上一次还没跑完');
    const j = { at: Date.now(), done: false, code: null, log: '' };
    jobs[name] = j;
    // detached：自成一个进程组，超时时整组结束（只杀 bash 的话 npm 等子进程还在跑，任务一直显示没完）
    const p = spawn('bash', ['-c', cmd], { windowsHide: true, cwd: HOME, detached: true, env: { ...process.env, DEBIAN_FRONTEND: 'noninteractive' } });
    const isApt = /\b(apt|apt-get|dpkg)\b/.test(cmd);
    const add = (d) => { j.log = (j.log + d).slice(-20000); };
    p.stdout.on('data', add); p.stderr.on('data', add);
    const kill = setTimeout(() => {
      // 系统更新中途强停可能把软件包弄坏，只提示不停
      if (isApt) return add('\n已经跑了 15 分钟（系统更新中途强停会弄坏软件包，不强停），继续等…\n');
      add('\n超过 15 分钟，已中止\n');
      try { process.kill(-p.pid, 'SIGTERM'); } catch { p.kill('SIGTERM'); }
    }, 15 * 60e3);
    p.on('close', async (code) => {
      clearTimeout(kill);
      cache.delete('apt'); // 装过东西，可更新数要重新查
      if (code === 0 && after) { try { add('\n' + ((await after()) || '')); } catch (e) { add('\n收尾失败：' + e.message); } }
      j.code = code; j.done = true;
      add(code === 0 ? '\n✓ 完成\n' : `\n✗ 失败（退出码 ${code}）\n`);
    });
    p.on('error', (e) => { add('启动失败：' + e.message); j.code = -1; j.done = true; });
    return j;
  }
  function updateComponent(name) {
    const c = COMPS[name];
    if (!c || !c.cmd) throw new Error('这个组件不能在这里升级');
    const after = name === 'cloudcli' ? async () => {
      if (!(await wb.active())) return '工作台没开着，下次进工作台时用新版';
      await run('systemctl', ['--user', 'restart', 'vpsc-cloudcli'], { timeout: 30e3 });
      await wb.start(); // 升级会覆盖 dist/，要把自动登录页重新写进去
      return '工作台已用新版重启';
    } : null;
    startJob(name, c.cmd, after);
    cache.delete('latest:' + name);
  }

  // ---------------------------------------------------------------- 概览补充
  async function tuning() {
    const [cc, sw, eo] = await Promise.all([
      fsp.readFile('/proc/sys/net/ipv4/tcp_congestion_control', 'utf8').catch(() => ''),
      fsp.readFile('/proc/sys/vm/swappiness', 'utf8').catch(() => ''),
      run('systemctl', ['is-active', 'earlyoom']),
    ]);
    return { cc: cc.trim() || null, swappiness: Number(sw) || null, earlyoom: eo.stdout.trim() === 'active' };
  }
  async function chatIndex() {
    const st = await wb.status();
    const root = st.root;
    const out = [];
    const scan = async (rel) => {
      let ents = [];
      const dir = path.join(root, rel, '.chats');
      try {
        if (await realInside(root, dir) !== dir) return;
        ents = await fsp.readdir(dir, { withFileTypes: true });
      } catch { return; }
      for (const e of ents) {
        if (!e.isFile() || !e.name.endsWith('.md')) continue;
        const s = await fsp.lstat(path.join(dir, e.name)).catch(() => null);
        if (s?.isFile()) out.push({ p: (rel ? rel + '/' : '') + '.chats/' + e.name, m: Math.round(s.mtimeMs), s: s.size });
      }
    };
    await scan('');
    let dirs = [];
    try { dirs = await fsp.readdir(root, { withFileTypes: true }); } catch { /* 主目录不存在 */ }
    const projects = [];
    for (const d of dirs) {
      if (!d.isDirectory() || d.name.startsWith('.') || d.name === 'node_modules') continue;
      projects.push(d.name);
      await scan(d.name);
    }
    return { root, projects, files: out };
  }
  async function chatFile(root, rel) {
    const f = path.resolve(root, String(rel || ''));
    if (!f.startsWith(root + '/') || !f.endsWith('.md') || path.basename(path.dirname(f)) !== '.chats') throw new Error('bad path');
    if (await realInside(root, f) !== f) throw new Error('聊天记录路径经过链接');
    const file = await fsp.open(f, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      if (await fsp.readlink('/proc/self/fd/' + file.fd) !== f || !(await file.stat()).isFile()) throw new Error('聊天记录路径已改变');
      return await file.readFile();
    } finally { await file.close(); }
  }
  async function overview() {
    const [cv, t, idx, osr] = await Promise.all([
      cached('claude-ver', 60e3, claudeVersion),
      tuning(), chatIndex(),
      fsp.readFile('/etc/os-release', 'utf8').catch(() => ''),
    ]);
    const count = {};
    for (const f of idx.files) { const k = f.p.includes('/') && !f.p.startsWith('.chats/') ? f.p.split('/')[0] : ''; count[k] = (count[k] || 0) + 1; }
    return {
      claude: cv, tuning: t, root: idx.root,
      projects: idx.projects.map((n) => ({ name: n, chats: count[n] || 0 })),
      rootChats: count[''] || 0,
      os: (osr.match(/^PRETTY_NAME="?([^"\n]+)/m) || [])[1] || os.type(), kernel: os.release(),
    };
  }

  // ---------------------------------------------------------------- 环境监测
  async function env() {
    const [ps, failed, ufailed, ss, f2b, last, t] = await Promise.all([
      run('ps', ['-eo', 'pid,rss,pcpu,etimes,comm,args', '--sort=-rss', '--no-headers']),
      run('systemctl', ['--failed', '--no-legend', '--plain']),
      run('systemctl', ['--user', '--failed', '--no-legend', '--plain']),
      run('ss', ['-ltnpH']),
      run('sudo', ['-n', 'fail2ban-client', 'status', 'sshd'], { timeout: 10e3 }),
      run('last', ['-n', '8', '-i', '-w'], { timeout: 10e3 }),
      tuning(),
    ]);
    const procs = ps.stdout.split('\n').filter(Boolean).slice(0, 10).map((l) => {
      const m = l.trim().match(/^(\d+)\s+(\d+)\s+([\d.]+)\s+(\d+)\s+(\S+)\s+(.*)$/);
      return m && { pid: +m[1], rss: +m[2] * 1024, cpu: +m[3], age: +m[4], comm: m[5], args: m[6].slice(0, 120) };
    }).filter(Boolean);
    const units = (s, scope) => s.stdout.split('\n').filter(Boolean).map((l) => ({ scope, unit: l.trim().split(/\s+/)[0] }));
    const listen = ss.stdout.split('\n').filter(Boolean).map((l) => {
      const parts = l.trim().split(/\s+/);
      const proc = (l.match(/users:\(\("([^"]+)"/) || [])[1] || '';
      return { addr: parts[3], proc };
    });
    const f2bNum = (k) => Number((f2b.stdout.match(new RegExp(k + ':\\s*(\\d+)')) || [])[1]);
    const logins = last.stdout.split('\n').filter((l) => /^\S+\s+pts\//.test(l) && !/\s0\.0\.0\.0\s/.test(l)).slice(0, 6).map((l) => {
      const p = l.trim().split(/\s+/);
      return { user: p[0], from: p[2], when: p.slice(3, 7).join(' '), still: /still logged in/.test(l) };
    });
    const swappinessOk = t.swappiness != null && t.swappiness <= 30;
    return {
      procs, failed: [...units(failed, 'system'), ...units(ufailed, 'user')], listen, tuning: t, swappinessOk,
      fail2ban: f2b.code === 0 ? { banned: f2bNum('Currently banned'), total: f2bNum('Total banned'), failed: f2bNum('Currently failed') } : null,
      logins,
    };
  }

  // ---------------------------------------------------------------- 远程维护
  const UNITS = { 'vpsc-agent': '管理接口', 'vpsc-ttyd': '网页终端', 'vpsc-cloudcli': '工作台（CloudCLI）' };
  const duOf = async (p) => { const r = await run('du', ['-sb', p], { timeout: 30e3 }); return parseInt(r.stdout, 10) || 0; };
  // 旧版 Claude Code（原生安装版每个版本一个约 400 MB 的文件）：留当前版、比它旧的上一个（出问题能退回）、
  // 还有正在跑的会话用着的；不知道当前是哪个时一个都不动
  const CL_VER = path.join(HOME, '.local/share/claude/versions');
  async function claudeOld() {
    let names = []; try { names = await fsp.readdir(CL_VER); } catch { return { list: [], size: 0 }; }
    const cur = await fsp.realpath(path.join(HOME, '.local/bin/claude')).then((p) => (path.dirname(p) === CL_VER ? path.basename(p) : '')).catch(() => '');
    if (!cur) return { list: [], size: 0 };
    const keep = new Set([cur]);
    for (const pid of (await run('pgrep', ['-x', 'claude'])).stdout.split('\n').filter(Boolean)) {
      const exe = await fsp.readlink(`/proc/${pid}/exe`).catch(() => '');
      if (exe.startsWith(CL_VER + '/')) keep.add(path.basename(exe).replace(/ \(deleted\)$/, ''));
    }
    const vers = names.filter((n) => /^\d+\.\d+\.\d+$/.test(n)).sort(cmpVer).reverse();
    const prev = vers.find((v) => cmpVer(v, cur) < 0);
    if (prev) keep.add(prev);
    const list = []; let size = 0;
    for (const v of vers) {
      if (keep.has(v)) continue;
      const st = await fsp.lstat(path.join(CL_VER, v)).catch(() => null); if (!st) continue;
      list.push(v); size += st.isDirectory() ? await duOf(path.join(CL_VER, v)) : st.size;
    }
    return { list, size, keep: [...keep] };
  }
  async function maint() {
    const [up, claudes, tmux, jd, units] = await Promise.all([
      // apt list 每次要 1–3 秒 CPU：查一次、缓存 10 分钟，总数和安全更新数都从这一份里数
      cached('apt', 600e3, async () => (await sh('apt list --upgradable 2>/dev/null', { timeout: 30e3 })).stdout),
      run('pgrep', ['-c', '-x', 'claude']),
      run('tmux', ['ls']),
      run('journalctl', ['--disk-usage']),
      Promise.all(Object.entries(UNITS).map(async ([u, label]) => {
        const r = await run('systemctl', ['--user', 'show', u, '-p', 'ActiveState,MemoryCurrent,ActiveEnterTimestamp']);
        const kv = Object.fromEntries(r.stdout.split('\n').filter(Boolean).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
        const mem = Number(kv.MemoryCurrent);
        return { unit: u, label, state: kv.ActiveState, mem: Number.isFinite(mem) ? mem : null, since: kv.ActiveEnterTimestamp || '' };
      })),
    ]);
    const reboot = fs.existsSync('/var/run/reboot-required');
    let pkgs = '';
    if (reboot) pkgs = (await fsp.readFile('/var/run/reboot-required.pkgs', 'utf8').catch(() => '')).split('\n').filter(Boolean).join('、');
    const sizes = await cached('du', 120e3, async () => ({
      npm: await duOf(path.join(HOME, '.npm')),
      paste: await duOf(path.join(LOG_DIR, 'paste')),
      trash: await duOf(path.join(HOME, '.local/share/Trash')),
      apt: await duOf('/var/cache/apt/archives'),
      claude: (await claudeOld()).size,
    }));
    const jm = jd.stdout.match(/take up ([\d.]+)([KMGT]?)/);
    const journal = jm ? Number(jm[1]) * ({ '': 1, K: 1024, M: 2 ** 20, G: 2 ** 30, T: 2 ** 40 }[jm[2]]) : null;
    return {
      updates: { all: (up.match(/upgradable/g) || []).length, security: (up.match(/^.*-security.*$/gm) || []).length },
      reboot, rebootPkgs: pkgs,
      claudeProcs: parseInt(claudes.stdout, 10) || 0,
      tmux: tmux.code === 0 ? tmux.stdout.split('\n').filter(Boolean).length : 0,
      sizes: { ...sizes, journal }, units, jobs: Object.fromEntries(Object.entries(jobs).filter(([k]) => k.startsWith('m:')).map(([k, j]) => [k.slice(2), { at: j.at, done: j.done, code: j.code, log: tail(j.log) }])),
    };
  }
  async function maintAction(action, arg) {
    const done = (msg) => { cache.delete('du'); return { ok: true, msg }; };
    switch (action) {
      case 'clean-npm': await run('rm', ['-rf', path.join(HOME, '.npm/_cacache'), path.join(HOME, '.npm/_npx')]); return done('npm 缓存已清');
      case 'clean-claude': {
        const { list, keep } = await claudeOld(); // 删之前重新判断一遍（期间可能升级过、开了新会话）
        for (const v of list) await fsp.rm(path.join(CL_VER, v), { recursive: true, force: true });
        return done(list.length ? `删掉旧版 ${list.join('、')}，保留 ${keep.join('、')}` : '没有可清理的旧版');
      }
      case 'clean-trash': await run('rm', ['-rf', path.join(HOME, '.local/share/Trash/files'), path.join(HOME, '.local/share/Trash/info')]); return done('回收站已清空');
      case 'clean-journal': {
        const r = await run('sudo', ['-n', 'journalctl', '--vacuum-size=200M'], { timeout: 60e3 });
        if (r.code) throw new Error(r.stderr.trim() || '失败');
        return done('系统日志已压到 200 MB 以内');
      }
      case 'clean-apt': {
        const r = await run('sudo', ['-n', 'apt-get', 'clean'], { timeout: 60e3 });
        if (r.code) throw new Error(r.stderr.trim() || '失败');
        return done('apt 安装包缓存已清');
      }
      case 'updates': startJob('m:updates', `bash "${APP}/harden.sh" --updates`); return { ok: true, msg: '开始安装更新，进度见下方' };
      case 'harden-check': {
        const r = await run('bash', [path.join(APP, 'harden.sh')], { timeout: 90e3 });
        return { ok: true, out: (r.stdout + r.stderr).trim() };
      }
      case 'restart-unit': {
        if (!UNITS[arg]) throw new Error('bad unit');
        if (arg === 'vpsc-agent') { setTimeout(() => run('systemctl', ['--user', 'restart', arg]), 300); return { ok: true, msg: '管理接口正在重启，几秒后恢复' }; }
        const r = await run('systemctl', ['--user', 'restart', arg], { timeout: 30e3 });
        if (r.code) throw new Error(r.stderr.trim() || '重启失败');
        if (arg === 'vpsc-cloudcli') await wb.start();
        return { ok: true, msg: `${UNITS[arg]}已重启` };
      }
      case 'reboot':
        setTimeout(() => run('sudo', ['-n', 'systemctl', 'reboot']), 1500);
        return { ok: true, msg: 'VPS 正在重启，约 1 分钟后自动重连' };
      default: throw new Error('bad action');
    }
  }

  // ---------------------------------------------------------------- MCP 注册（本机桥接用）
  // 直接改配置文件里的 mcpServers，不调用 claude 命令：
  // 每启动一次 claude 都可能顺手刷新登录凭证，和正在跑的 claude 抢着轮换 refresh token 会把账号顶成未登录（11-25 踩过）。
  function mcpFile(slot) {
    if (slot !== 'default' && !NAME_RE.test(slot || '')) throw new Error('bad slot');
    const files = slotPaths(slot).json;
    return files.find((f) => fs.existsSync(f)) || files[0];
  }
  async function mcpList(slot = 'default') {
    try {
      const j = JSON.parse(await fsp.readFile(mcpFile(slot), 'utf8'));
      return Object.entries(j.mcpServers || {}).map(([name, v]) => ({ name, type: v.type || (v.command ? 'stdio' : ''), url: v.url || null, command: v.command ? [v.command, ...(v.args || [])].join(' ') : null }));
    } catch { return []; }
  }
  async function editMcp(slot, fn) {
    let f = mcpFile(slot);
    try { f = await fsp.realpath(f); } catch { /* 还不存在 */ } // 是软链接就改它指向的文件，别把链接换成普通文件
    const readJ = async () => {
      try { return JSON.parse(await fsp.readFile(f, 'utf8')); } catch (e) { if (e.code === 'ENOENT') return {}; throw new Error('读配置失败：' + e.message); }
    };
    // 读完马上写，窗口只有几毫秒，尽量不覆盖 claude 刚写的内容
    const apply = async () => {
      const j = await readJ();
      j.mcpServers = j.mcpServers || {};
      fn(j.mcpServers);
      const tmp = f + '.vpsc-tmp';
      await fsp.writeFile(tmp, JSON.stringify(j, null, 2), { mode: 0o600 });
      await fsp.rename(tmp, f);
      return JSON.stringify(j.mcpServers);
    };
    // 正在跑的 claude 会拿内存里的旧配置整份写回，把刚改的冲掉：隔 2 秒读回核对，不对再写一次
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    for (let i = 0; i < 2; i++) {
      const want = await apply();
      await sleep(2000);
      if (JSON.stringify((await readJ()).mcpServers || {}) === want) return;
    }
    throw new Error('改完又被正在运行的 Claude 覆盖了：先退出正在跑的 Claude 会话再试');
  }
  async function mcpAction(b) {
    const { action, name, slot = 'default' } = b;
    if (!NAME_RE.test(name || '')) throw new Error('名字只能用字母、数字、- 和 _');
    if (action === 'remove') { await editMcp(slot, (m) => { delete m[name]; }); return { ok: true }; }
    if (action !== 'add') throw new Error('bad action');
    let entry;
    if (b.transport === 'http' || b.transport === 'sse') {
      if (!/^http:\/\/127\.0\.0\.1:\d+(\/[\w./-]*)?$/.test(b.url || '')) throw new Error('网址要是 http://127.0.0.1:端口/路径');
      entry = { type: b.transport, url: b.url };
    } else if (b.transport === 'stdio') {
      const cmd = Array.isArray(b.command) ? b.command.map(String) : [];
      if (!cmd.length) throw new Error('缺少命令');
      const env = {};
      for (const [k, v] of Object.entries(b.env || {})) {
        if (!/^[A-Z_][A-Z0-9_]*$/.test(k)) throw new Error('环境变量名不对：' + k);
        env[k] = String(v);
      }
      entry = { type: 'stdio', command: cmd[0], args: cmd.slice(1), env };
    } else throw new Error('bad transport');
    await editMcp(slot, (m) => { m[name] = entry; });
    return { ok: true };
  }

  // ---------------------------------------------------------------- 多 agent 协同
  // Claude / 反重力 调 Codex：都注册同一个 Codex 桥（codex-mcp.js 包 codex exec）。
  // 反过来「Claude 调反重力」走工作流派单（agy -p，每单一次性沙箱）：Google 条款第 6 节允许未改动的 agy 被别的程序当工具调用（12-01 核对）。
  const BRIDGE = path.join(APP, 'codex-mcp.js');
  const BRIDGE_NAME = 'codex';
  const bridgeEntry = () => ({ type: 'stdio', command: process.execPath, args: [BRIDGE], env: {} });
  const isOurs = (v) => Boolean(v && Array.isArray(v.args) && v.args.includes(BRIDGE));
  // Antigravity CLI 的用户级 MCP 配置（agy mcp add 实测写这里；没有就新建）
  const AGY_MCP = path.join(HOME, '.gemini', 'config', 'mcp_config.json');
  async function readJ(f) { try { return JSON.parse(await fsp.readFile(f, 'utf8')); } catch (e) { if (e.code === 'ENOENT') return null; throw new Error(`读 ${f} 失败：${e.message}`); } }
  async function editAgyMcp(fn) {
    const j = (await readJ(AGY_MCP)) || {};
    j.mcpServers = j.mcpServers || {};
    fn(j.mcpServers);
    await fsp.mkdir(path.dirname(AGY_MCP), { recursive: true, mode: 0o700 });
    const tmp = AGY_MCP + '.vpsc-tmp';
    await fsp.writeFile(tmp, JSON.stringify(j, null, 2), { mode: 0o600 });
    await fsp.rename(tmp, AGY_MCP);
  }
  // Codex 的命令沙箱靠 bwrap 建用户命名空间；Ubuntu 24.04 默认 apparmor_restrict_unprivileged_userns=1 会挡掉
  async function sandboxOk() {
    return cached('bwrap', 10 * 60e3, async () => {
      if (!fs.existsSync('/usr/bin/bwrap')) return { ok: false, why: '没装 bubblewrap' };
      const r = await run('/usr/bin/bwrap', ['--ro-bind', '/', '/', '--unshare-net', '--', '/bin/true'], { timeout: 8000 });
      if (r.code === 0) return { ok: true };
      return { ok: false, why: (r.stderr || '').trim().split('\n').pop() || `退出码 ${r.code}` };
    });
  }
  async function collabStatus() {
    const codexVer = fs.existsSync(CODEX) ? firstVer((await run(CODEX, ['--version'])).stdout) : null;
    const agyVer = fs.existsSync(AGY) ? firstVer((await run(AGY, ['--version'], { timeout: 8000 })).stdout) : null;
    const claude = [];
    for (const slot of await listSlotNames()) {
      let linked = false;
      try { const j = await readJ(mcpFile(slot)); linked = isOurs(j && j.mcpServers && j.mcpServers[BRIDGE_NAME]); } catch { /* 读不了当没连 */ }
      claude.push({ slot, linked });
    }
    let agyLinked = false;
    try { const j = await readJ(AGY_MCP); agyLinked = isOurs(j && j.mcpServers && j.mcpServers[BRIDGE_NAME]); } catch { /* 同上 */ }
    return {
      codex: { installed: Boolean(codexVer), version: codexVer, loggedIn: fs.existsSync(path.join(HOME, '.codex', 'auth.json')), sandbox: await sandboxOk() },
      agy: { installed: Boolean(agyVer), version: agyVer, linked: agyLinked },
      claude,
      bridge: fs.existsSync(BRIDGE),
    };
  }
  async function collabAction(b) {
    const on = b.action === 'link';
    if (!on && b.action !== 'unlink') throw new Error('bad action');
    if (on && !fs.existsSync(BRIDGE)) throw new Error('VPS 上没有 codex-mcp.js，先运行一次部署');
    if (on && !fs.existsSync(CODEX)) throw new Error('VPS 上还没装 Codex CLI');
    const set = (m) => { if (on) m[BRIDGE_NAME] = bridgeEntry(); else if (isOurs(m[BRIDGE_NAME])) delete m[BRIDGE_NAME]; };
    if (b.target === 'agy') {
      // Gemini 系的配置不认 type 字段，只留 command/args
      // 格式照 agy mcp add 写出来的样子（11-26 实测：~/.gemini/config/mcp_config.json）
      await editAgyMcp((m) => { if (on) m[BRIDGE_NAME] = { command: process.execPath, args: [BRIDGE], disabled: false }; else if (isOurs(m[BRIDGE_NAME])) delete m[BRIDGE_NAME]; });
      return { ok: true };
    }
    if (b.target !== 'claude') throw new Error('bad target');
    const slots = b.slot ? [b.slot] : await listSlotNames();
    const errs = [];
    for (const s of slots) {
      try {
        const j = await readJ(mcpFile(s));
        const cur = j && j.mcpServers && j.mcpServers[BRIDGE_NAME];
        if (on && cur && !isOurs(cur)) { errs.push(`${s}：已有一个叫 codex 的 MCP（不是这里装的），没动它`); continue; }
        await editMcp(s, set);
      } catch (e) { errs.push(`${s}：${e.message}`); }
    }
    return { ok: !errs.length, errors: errs, note: '已经开着的 Claude 会话要重开才会加载' };
  }
  // 工作流桥：主控 Claude 派单给 Codex / Cursor / OpenCode / Grok（flow-mcp.js → flow.js）
  const FLOW_BRIDGE = path.join(APP, 'flow-mcp.js');
  const isFlow = (v) => Boolean(v && Array.isArray(v.args) && v.args.includes(FLOW_BRIDGE));
  // 进展钩子（flow-hook.js，UserPromptSubmit）：和 MCP 一起开关，Claude 每收到一条消息就知道工作流的新进展
  const flowHooks = require('./hooks.js')({ script: path.join(APP, 'flow-hook.js'), evs: ['UserPromptSubmit'], timeout: 5, listSlotNames, slotPaths });
  async function flowLinkStatus() {
    const out = [];
    let hk = {};
    try { hk = Object.fromEntries((await flowHooks.status()).slots.map((x) => [x.slot, x.on])); } catch { /* 当没装 */ }
    for (const slot of await listSlotNames()) {
      let linked = false;
      try { const j = await readJ(mcpFile(slot)); linked = isFlow(j && j.mcpServers && j.mcpServers.flow); } catch { /* 当没连 */ }
      out.push({ slot, linked, hook: Boolean(hk[slot]) });
    }
    return out;
  }
  // 老版本只连了 MCP：服务起来时把钩子补上（只在已经连了的情况下）
  setTimeout(async () => {
    try {
      const st = await flowLinkStatus();
      if (st.some((x) => x.linked) && st.some((x) => x.linked && !x.hook) && fs.existsSync(path.join(APP, 'flow-hook.js'))) await flowHooks.setup(true);
    } catch { /* 下次再说 */ }
  }, 8e3).unref();
  // 反重力（agy / 连到这台 VPS 的反重力桌面版）里的模型来调工作流：反重力自己用我们的工具，不是我们去操控反重力（条款允许的方向）
  const AGY_VIA = '反重力';
  async function agyFlowLinked() { try { const j = await readJ(AGY_MCP); return isFlow(j && j.mcpServers && j.mcpServers.flow); } catch { return false; } }
  async function agyFlowLink(on) {
    if (on && !fs.existsSync(FLOW_BRIDGE)) throw new Error('VPS 上没有 flow-mcp.js，先运行一次部署');
    const j = await readJ(AGY_MCP);
    const cur = j && j.mcpServers && j.mcpServers.flow;
    if (on && cur && !isFlow(cur)) throw new Error('反重力里已有一个叫 flow 的工具（不是这里装的），没动它');
    await editAgyMcp((m) => { if (on) m.flow = { command: process.execPath, args: [FLOW_BRIDGE], env: { VPSC_FLOW_VIA: 'agy' }, disabled: false }; else if (isFlow(m.flow)) delete m.flow; });
    return { ok: true, note: '反重力要重开（或在它的 MCP 设置里刷新）才会加载' };
  }
  async function flowLink(on) {
    if (on && !fs.existsSync(FLOW_BRIDGE)) throw new Error('VPS 上没有 flow-mcp.js，先运行一次部署');
    const errs = [];
    for (const s of await listSlotNames()) {
      try {
        const j = await readJ(mcpFile(s));
        const cur = j && j.mcpServers && j.mcpServers.flow;
        if (on && cur && !isFlow(cur)) { errs.push(`${s}：已有一个叫 flow 的 MCP（不是这里装的），没动它`); continue; }
        await editMcp(s, (m) => { if (on) m.flow = { type: 'stdio', command: process.execPath, args: [FLOW_BRIDGE], env: {} }; else if (isFlow(m.flow)) delete m.flow; });
      } catch (e) { errs.push(`${s}：${e.message}`); }
    }
    try { await flowHooks.setup(on); } catch (e) { errs.push('进展钩子：' + e.message); }
    return { ok: !errs.length, errors: errs, slots: await flowLinkStatus(), note: '已经开着的 Claude 会话要重开才会加载' };
  }
  async function listening(ports) {
    const r = await run('ss', ['-ltnH']);
    const set = new Set(r.stdout.split('\n').map((l) => (l.trim().split(/\s+/)[3] || '').split(':').pop()));
    return Object.fromEntries(ports.map((p) => [p, set.has(String(p))]));
  }

  // ---------------------------------------------------------------- 服务日志
  // 只认白名单里的名字，不拼用户输入进命令
  const LOG_SRC = {
    'vpsc-agent': { user: 'vpsc-agent' }, 'vpsc-ttyd': { user: 'vpsc-ttyd' }, 'vpsc-cloudcli': { user: 'vpsc-cloudcli' },
    'vpsc-desktop': { files: ['.xvnc.log', '.websockify.log', 'vps-console/stream/selkies.log', '.chrome.log'] },
    'vpsc-fec': { files: ['vps-console/stream/fec.log'] },
    'sys:ssh': { sys: 'ssh' }, 'sys:fail2ban': { sys: 'fail2ban' }, 'sys:unattended-upgrades': { sys: 'unattended-upgrades', file: '/var/log/unattended-upgrades/unattended-upgrades.log' },
  };
  const WARN_RE = /warn|error|fail|fatal|panic|denied|refused|exception|错误|失败|拒绝|超时/i;
  async function logRedactor() {
    // 旧日志会直接回显启动参数；每次查看都读当前值，轮换后也无需重启 agent。
    const secrets = [];
    for (const name of ['fec.key', 'token', 'vnc.pass']) {
      try {
        const value = (await fsp.readFile(path.join(HOME, '.config', 'vpsc', name), 'utf8')).trim();
        if (value) secrets.push(value);
      } catch (e) { if (e.code !== 'ENOENT') throw e; }
    }
    secrets.sort((a, b) => b.length - a.length);
    // 也遮住历史凭证和别的服务写出的字段，包括带空格的引号值及 HTTP 认证头。
    // 字段名前面只认整词或 api_key / x-vpsc-token 这类带分隔符的前缀，monkey= / compass= 这种不算；
    // vnc / fec 不当字段名（「vnc: 已连接」是正常日志），它们的真值上面已按原值遮住
    const label = /(?<![A-Za-z0-9])(?:[\w-]*[_-])?(?:token|pass(?:word|wd|phrase)?|pwd|secret|key|authorization)["']?[ \t]*[:=][ \t]*/;
    const option = /(?:^|\s)(?:-k|--[\w-]*(?:key|token|pass(?:word|wd|phrase)?|secret))[ \t]+/;
    const value = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;&]+/;
    const field = new RegExp('(' + label.source + '|' + option.source + ')(' + value.source + ')', 'gi');
    return (line) => {
      for (const value of secrets) line = line.split(value).join('***');
      return line.replace(/(\b(?:Bearer|Basic)[ \t]+)[^\s,'";&]+/gi, '$1***')
        .replace(field, (_m, prefix, value) => prefix + (/^["']/.test(value) ? value[0] + '***' + value[0] : '***'));
    };
  }
  async function logs(unit, n, pri) {
    const src = LOG_SRC[unit];
    if (!src) throw new Error('不认识的服务');
    n = Math.min(Math.max(Number(n) || 300, 10), 2000);
    const jargs = ['-n', String(n), '--no-pager', '-o', 'short-iso', ...(pri ? ['-p', 'warning'] : [])];
    const redact = await logRedactor();
    const lines = (s) => String(s || '').split('\n').filter((l) => l && l !== '-- No entries --').map(redact);
    if (src.user) {
      const r = await run('journalctl', ['--user', '-u', src.user, ...jargs], { timeout: 15e3 });
      return { lines: lines(r.stdout), note: r.stdout.trim() ? '' : '这个服务还没有日志（可能从没启动过）' };
    }
    if (src.files) {
      const out = [];
      for (const rel of src.files) {
        const f = path.join(HOME, rel);
        let txt;
        try { txt = await fsp.readFile(f, 'utf8'); } catch { continue; }
        // 从完整行开始，否则窗口边界可能切在凭证中间，剩下半截无法按原值识别。
        const cut = txt.length - 400e3;
        if (cut > 0) {
          const newline = txt.indexOf('\n', cut - 1);
          txt = newline < 0 ? '' : txt.slice(newline + 1);
        }
        let ls = lines(txt);
        if (pri) ls = ls.filter((l) => WARN_RE.test(l));
        out.push(`==== ~/${rel} ====`, ...ls.slice(-Math.ceil(n / src.files.length)));
      }
      return { lines: out, note: out.length ? '' : '没有日志文件（还没启动过）' };
    }
    // 系统服务：普通用户读不到系统日志，用免密 sudo；没有就说明一下
    const r = await run('sudo', ['-n', 'journalctl', '-u', src.sys, ...jargs], { timeout: 15e3 });
    let ls = r.code === 0 ? lines(r.stdout) : [];
    if (src.file && !ls.length) {
      const t = await run('sudo', ['-n', 'tail', '-n', String(n), src.file], { timeout: 10e3 });
      if (t.code === 0) ls = lines(t.stdout).filter((l) => !pri || WARN_RE.test(l));
    }
    if (r.code !== 0 && !ls.length) return { lines: [], note: '读系统日志要 sudo 免密（这台 VPS 没开）。可以在终端里运行：sudo journalctl -u ' + src.sys + ' -n 100' };
    return { lines: ls, note: ls.length ? '' : '没有日志' };
  }

  // ---------------------------------------------------------------- 路由
  return async function handle(p, M, q, readBody, send, res) {
    if (p === '/logs') {
      try { return send(res, 200, await logs(q.get('unit'), q.get('n'), q.get('pri') === 'warning')), true; } catch (e) { return send(res, 400, { error: e.message }), true; }
    }
    if (p === '/overview') return send(res, 200, await overview()), true;
    if (p === '/components' && M === 'GET') return send(res, 200, await components(q.get('force') === '1')), true;
    if (p === '/components' && M === 'POST') {
      const { name } = await readBody(); updateComponent(name); return send(res, 200, { ok: true }), true;
    }
    if (p === '/env') return send(res, 200, await env()), true;
    if (p === '/maint' && M === 'GET') return send(res, 200, await maint()), true;
    if (p === '/maint' && M === 'POST') { const b = await readBody(); return send(res, 200, await maintAction(b.action, b.arg)), true; }
    if (p === '/mcp' && M === 'GET') return send(res, 200, { list: await mcpList(q.get('slot') || 'default') }), true;
    if (p === '/mcp' && M === 'POST') return send(res, 200, await mcpAction(await readBody())), true;
    if (p === '/flow/link' && M === 'GET') return send(res, 200, { slots: await flowLinkStatus(), agy: { installed: fs.existsSync(AGY), linked: await agyFlowLinked() }, exe: process.execPath, bridge: FLOW_BRIDGE, via: AGY_VIA }), true;
    if (p === '/flow/link' && M === 'POST') { const b = await readBody(); return send(res, 200, b.target === 'agy' ? await agyFlowLink(Boolean(b.on)) : await flowLink(Boolean(b.on))), true; }
    if (p === '/collab' && M === 'GET') return send(res, 200, await collabStatus()), true;
    if (p === '/collab' && M === 'POST') return send(res, 200, await collabAction(await readBody())), true;
    if (p === '/listening') return send(res, 200, await listening((q.get('ports') || '').split(',').map(Number).filter((n) => n > 0 && n < 65536).slice(0, 40))), true;
    if (p === '/chats/index') return send(res, 200, await chatIndex()), true;
    if (p === '/chats/file') {
      const { root } = await wb.status();
      const buf = await chatFile(root, q.get('p'));
      res.writeHead(200, { 'content-type': 'text/markdown; charset=utf-8', 'content-length': buf.length });
      res.end(buf);
      return true;
    }
    return false;
  };
};
