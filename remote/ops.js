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
const { redactStyle } = require('./flow-private-output.js');
const { spawn } = require('child_process');
const readBytes = require('util').promisify(fs.read);

// 按打开时的长度定位，只多读一个字节判断首行是否完整。整行截断才不会漏出凭证的后半截。
async function readLogTail(file, limit = 400000) {
  const fd = require('./platform/index.js').openNoFollow(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0));
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw Error('日志不是普通文件');
    const size = Math.min(st.size, limit + 1), buf = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      const { bytesRead } = await readBytes(fd, buf, offset, size - offset, st.size - size + offset);
      if (!bytesRead) throw Error('日志已截短，请刷新');
      offset += bytesRead;
    }
    const start = size <= limit ? 0 : buf.indexOf(10) + 1;
    if (size > limit && !start) return '';
    const end = fs.fstatSync(fd).size === st.size ? size : buf.lastIndexOf(10) + 1;
    return buf.toString('utf8', start, end);
  } finally { fs.closeSync(fd); }
}

// 只报告本地包索引里的候选，不能把查询失败、截断或未知输出解释成零条。
function updateError(text) {
  if (/could not (?:get|acquire).*lock|unable to (?:acquire|lock)|lock-frontend|lock is held/i.test(text)) return '软件包锁被占用';
  if (/failed to fetch|could not resolve|temporary failure resolving|index files failed|GPG error|NO_PUBKEY|\brepository\b.*(?:not signed|no longer|does not have|not valid|invalid|failed|expired)/i.test(text))
    return '软件仓库访问或校验失败';
  return '';
}
async function availableUpdates(run) {
  const r = await run('apt', ['list', '--upgradable'], { timeout: 30000, env: { ...process.env, LC_ALL: 'C' } });
  const unknown = reason => ({ all: null, security: null, reason: '未知，' + reason });
  const problem = updateError(r.stderr);
  if (problem || r.code !== 0 || /^[EW]:/m.test(r.stderr || '')) return unknown(problem || '读取软件包列表失败');
  const lines = (r.stdout || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  if (!/^Listing\.\.\.(?: Done)?$/.test(lines.shift() || '')) return unknown('无法识别软件包列表');
  let security = 0;
  for (const line of lines) {
    const row = /^\S+?\/(\S+)\s+\S+\s+\S+\s+\[upgradable from: .+\]$/.exec(line);
    if (!row) return unknown('软件包列表不完整');
    if (row[1].split(',').some(source => source.endsWith('-security'))) security++;
  }
  return { all: lines.length, security };
}

const UPGRADE_LOG = '/var/log/unattended-upgrades/unattended-upgrades.log';
// 只提取固定的结论和时间，不把包含仓库地址、用户名等的原始报错传给页面。
function upgradeHistory(text, now, prior = {}) {
  // 日志可能在同一轮中途轮转。保留安装时间和未结束的错误，本轮结果必须取自当前文件。
  let last = null, installed = prior.installed || '', failure = prior.failure;
  for (const line of text.split('\n')) {
    const m = /^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)(?:[,.]\d+)?\s+(INFO|WARNING|ERROR|CRITICAL)\s+(.+)/.exec(line);
    if (!m) continue;
    const [, time, level, msg] = m;
    const at = Date.parse(time.replace(' ', 'T'));
    if (!Number.isFinite(at)) continue;
    const error = updateError(msg);
    if (error || level === 'ERROR' || level === 'CRITICAL') {
      last = failure = { at, error: error || '自动安装失败' };
    } else if (/^Starting unattended upgrades script/.test(msg)) {
      failure = null;
      last = { at, error: '本轮结果未知' };
    } else if (failure) last = failure;
    else if (/^All upgrades installed\s*$/.test(msg)) {
      if (at <= now) installed = time;
      last = { at, result: '本轮已安装更新' };
    }
    else if (/^No packages found that can be upgraded unattended/.test(msg)) last = { at, result: '本轮无可自动安装的更新' };
  }
  return { last, installed, failure };
}
async function automaticUpdates(run, tail, now) {
  const [[enabled, timer, service], previous, text] = await Promise.all([
    require('./platform/linux.js').upgradeUnits(run),
    tail(UPGRADE_LOG + '.1').catch(() => ''),
    tail(UPGRADE_LOG).catch(() => ''),
  ]);
  const { last, installed } = upgradeHistory(text, now, upgradeHistory(previous, now));
  const stamp = Date.parse(timer.LastTriggerUSec);
  const checked = Number.isFinite(stamp) ? new Date(stamp).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : '未知';
  const stale = t => now - t > 48 * 3600e3;
  let reason;
  if (['disabled', 'masked'].includes(enabled.stdout?.trim())) reason = '自动安全更新未启用';
  else if (enabled.code !== 0 || enabled.stdout?.trim() !== 'enabled') reason = '自动安全更新启用状态未知';
  else if (timer.LoadState !== 'loaded' || !timer.ActiveState || !timer.UnitFileState) reason = '定时器状态未知';
  else if (timer.ActiveState !== 'active' || timer.UnitFileState !== 'enabled') reason = '定时器未启用或已停止';
  else if (service.LoadState !== 'loaded' || !service.ActiveState || !service.Result || !service.ExecMainStatus) reason = '最近运行结果未知';
  else if (service.ActiveState === 'failed' || service.Result !== 'success' || service.ExecMainStatus !== '0') reason = '最近运行失败';
  else if (service.ActiveState !== 'inactive') reason = '运行尚未结束，结果未知';
  else if (!Number.isFinite(stamp) || stamp > now) reason = '最近触发时间未知';
  else if (stale(stamp)) reason = '定时器超过 48 小时未触发';
  else if (!last || last.at > now) reason = '安装结果未知，请核对日志及读取权限';
  else if (last.error) reason = last.error;
  else if (stale(last.at)) reason = '超过 48 小时没有新的运行记录';
  else if (last.at < Math.floor(stamp / 1000) * 1000) reason = '日志早于最近触发，本轮结果未知';
  const proof = installed ? '最近成功安装 ' + installed + '（服务器时间）' : '未找到成功安装记录';
  return { ok: !reason && Boolean(installed), detail: [reason || last.result, '最近触发 ' + checked, proof].join('，') };
}

async function updateHealth(run, { tail = readLogTail, stat = fsp.stat, now = Date.now(), available = () => availableUpdates(run) } = {}) {
  const [updates, autoUpdates, reboot] = await Promise.all([
    available(), automaticUpdates(run, tail, now),
    stat('/var/run/reboot-required').then(() => true, e => e.code === 'ENOENT' ? false : null),
  ]);
  const pkgs = reboot ? await tail('/var/run/reboot-required.pkgs', 8192).catch(() => '') : '';
  return { updates, autoUpdates, reboot, rebootPkgs: pkgs.split('\n').filter(Boolean).join('、') };
}

// 监听地址、主机防火墙、云规则是三个不同的证据来源。即使 UFW 中有允许行，也不能据此推断公网可达。
async function networkHealth(run) {
  const [{ listen, listenProblem }, ufw, sshd, recidive] = await require('./platform/linux.js').networkStatus(run);
  const services = {
    TCP: { 22: 'SSH 默认端口', 3001: '工作台', 3002: '工作台代理', 5900: '桌面', 6080: '桌面网页',
      6081: '视频网页', 7681: '终端', 7690: '管理接口', 7695: '网关', 8384: '同步管理', 22000: '同步' },
    UDP: { 60996: '视频纠错', 60997: '视频媒体', 22000: '同步 QUIC', 21027: '同步发现' },
  };
  const rows = [];
  const add = (name, ok, detail, hint = '') => rows.push({ name, ok, detail, hint });
  for (const protocol of ['TCP', 'UDP']) {
    const sockets = listen.filter(x => x.protocol === protocol && (!x.loopback || protocol === 'UDP' && [22000, 21027].includes(x.port)));
    const text = sockets.map(x => [x.family, x.addr, services[protocol][x.port]].filter(Boolean).join(' '));
    const unexpected = sockets.some(x => protocol !== 'TCP' || x.port !== 22 || x.proc && x.proc !== 'sshd');
    add(protocol + ' 监听范围', !listenProblem && !unexpected, [listenProblem, ...text].filter(Boolean).join('，') || '未发现非回环监听',
      '检查非回环地址和同步 UDP，视频使用时单独核对来源限制。监听地址不能证明公网可达');
  }
  if (ufw.code !== 0 || ufw.stderr?.trim() || !/^Status: (?:active|inactive)\s*$/m.test(ufw.stdout)) {
    add('主机防火墙 UFW', false, '未知，未取得有效状态', '请核对 UFW 是否可用及状态查询权限');
  } else if (/^Status: inactive\s*$/m.test(ufw.stdout)) {
    add('主机防火墙 UFW', false, '未启用', '请核对实际使用的主机防火墙和云端规则');
  } else {
    const rules = new Set();
    for (const line of ufw.stdout.split('\n')) {
      const m = /^\s*(\d+)(?::(\d+))?(?:\/udp)?\s+(\(v6\)\s+)?(ALLOW|DENY|REJECT|LIMIT)\b/.exec(line);
      if (!m) continue;
      for (const port of [60996, 60997]) if (+m[1] <= port && port <= +(m[2] || m[1]))
        rules.add('UDP ' + port + (m[3] ? ' IPv6 ' : ' IPv4 ') + m[4]);
    }
    add('主机防火墙 UFW', null, '已启用，' + (rules.size ? '视频相关规则 ' + [...rules].join('、') : '未识别出视频 UDP 专项规则') + '，实际来源限制和优先级待核对');
  }
  for (const [name, r] of [['sshd', sshd], ['recidive', recidive]]) {
    const known = r.code === 0 && !r.stderr?.trim() && r.stdout.split(/\r?\n/).some(s => s.trim() === 'Status for the jail: ' + name);
    add('fail2ban ' + name, known, known ? '已读到运行状态' : '未知，无法确认运行状态', '请核对服务、规则和读取权限');
  }
  add('云防火墙', null, '未知，请在云服务商控制台核对安全组、来源及 IPv4 和 IPv6 规则');
  return rows;
}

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
    // 安装更新经 harden.sh 间接调用 apt，命令行上看不到包管理器。
    const isApt = name === 'm:updates' || /\b(apt|apt-get|dpkg)\b/.test(cmd);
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
    const [ps, failed, ufailed, sockets, f2b, last, t, redact] = await Promise.all([
      run('ps', ['-eo', 'pid,rss,pcpu,etimes,comm,args', '--sort=-rss', '--no-headers']),
      run('systemctl', ['--failed', '--no-legend', '--plain']),
      run('systemctl', ['--user', '--failed', '--no-legend', '--plain']),
      require('./platform/linux.js').socketListeners(run),
      run('sudo', ['-n', 'fail2ban-client', 'status', 'sshd'], { timeout: 10e3 }),
      run('last', ['-n', '8', '-i', '-w'], { timeout: 10e3 }),
      tuning(),
      logRedactor().catch(() => (s) => s),
    ]);
    const procs = ps.stdout.split('\n').filter(Boolean).slice(0, 10).map((l) => {
      const m = l.trim().match(/^(\d+)\s+(\d+)\s+([\d.]+)\s+(\d+)\s+(\S+)\s+(.*)$/);
      return m && { pid: +m[1], rss: +m[2] * 1024, cpu: +m[3], age: +m[4], comm: m[5], args: redactStyle(redact(m[6])).slice(0, 120) };
    }).filter(Boolean);
    const units = (s, scope) => s.stdout.split('\n').filter(Boolean).map((l) => ({ scope, unit: l.trim().split(/\s+/)[0] }));
    const f2bNum = (k) => Number((f2b.stdout.match(new RegExp(k + ':\\s*(\\d+)')) || [])[1]);
    const jail = { banned: f2bNum('Currently banned'), total: f2bNum('Total banned'), failed: f2bNum('Currently failed') };
    const logins = last.stdout.split('\n').filter((l) => /^\S+\s+pts\//.test(l) && !/\s0\.0\.0\.0\s/.test(l)).slice(0, 6).map((l) => {
      const p = l.trim().split(/\s+/);
      return { user: p[0], from: p[2], when: p.slice(3, 7).join(' '), still: /still logged in/.test(l) };
    });
    const swappinessOk = t.swappiness != null && t.swappiness <= 30;
    return {
      procs, failed: [...units(failed, 'system'), ...units(ufailed, 'user')], ...sockets, tuning: t, swappinessOk,
      fail2ban: f2b.code === 0 && !f2b.stderr?.trim() && Object.values(jail).every(Number.isFinite) ? jail : null,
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
    const [health, claudes, tmux, jd, units] = await Promise.all([
      // apt list 每次要 1–3 秒 CPU：查一次、缓存 10 分钟，总数和安全更新数都从这一份里数
      updateHealth(run, { available: () => cached('apt', 600e3, () => availableUpdates(run)) }),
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
      ...health,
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
  function mcpEditor(file, name, fn) {
    const config = require('./file-update.js').mcpConfig(file);
    const value = j => JSON.stringify(j.mcpServers?.[name] ?? null);
    let original;
    const apply = () => value(config.edit(j => {
      // 其他键可以合并。重试时若同一项也被改过，交由用户确认。
      original ??= value(j);
      if (value(j) !== original) throw Error('同名 MCP 配置正在被别的程序改，请稍后再试');
      j.mcpServers ||= {};
      fn(j.mcpServers);
    }));
    return { apply, current: () => value(config.read()) };
  }
  async function editMcp(slot, name, fn) {
    const editor = mcpEditor(mcpFile(slot), name, fn);
    // Claude 可能把内存里的旧配置整份写回。放开锁再等，只核本次改的键。
    for (let i = 0; i < 2; i++) {
      const want = editor.apply();
      await new Promise(resolve => setTimeout(resolve, 2000));
      if (editor.current() === want) return;
    }
    throw new Error('改完又被正在运行的 Claude 覆盖了：先退出正在跑的 Claude 会话再试');
  }
  async function mcpAction(b) {
    const { action, name, slot = 'default' } = b;
    if (!NAME_RE.test(name || '')) throw new Error('名字只能用字母、数字、- 和 _');
    if (action === 'remove') { await editMcp(slot, name, (m) => { delete m[name]; }); return { ok: true }; }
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
    await editMcp(slot, name, (m) => { m[name] = entry; });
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
  async function editAgyMcp(name, fn) {
    await fsp.mkdir(path.dirname(AGY_MCP), { recursive: true, mode: 0o700 });
    mcpEditor(AGY_MCP, name, fn).apply();
  }
  function setBridge(m, name, on, isManaged, entry) {
    if (on) {
      if (m[name] && !isManaged(m[name])) throw Error('已有一个叫 ' + name + ' 的 MCP（不是这里装的），没动它');
      m[name] = entry;
    } else if (isManaged(m[name])) delete m[name];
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
    if (b.target === 'agy') {
      // Gemini 系的配置不认 type 字段，只留 command/args
      // 格式照 agy mcp add 写出来的样子（11-26 实测：~/.gemini/config/mcp_config.json）
      await editAgyMcp(BRIDGE_NAME, m => setBridge(m, BRIDGE_NAME, on, isOurs, { command: process.execPath, args: [BRIDGE], disabled: false }));
      return { ok: true };
    }
    if (b.target !== 'claude') throw new Error('bad target');
    const slots = b.slot ? [b.slot] : await listSlotNames();
    const errs = [];
    for (const s of slots) {
      try {
        await editMcp(s, BRIDGE_NAME, m => setBridge(m, BRIDGE_NAME, on, isOurs, bridgeEntry()));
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
    await editAgyMcp('flow', m => setBridge(m, 'flow', on, isFlow,
      { command: process.execPath, args: [FLOW_BRIDGE], env: { VPSC_FLOW_VIA: 'agy' }, disabled: false }));
    return { ok: true, note: '反重力要重开（或在它的 MCP 设置里刷新）才会加载' };
  }
  async function flowLink(on) {
    if (on && !fs.existsSync(FLOW_BRIDGE)) throw new Error('VPS 上没有 flow-mcp.js，先运行一次部署');
    const errs = [];
    for (const s of await listSlotNames()) {
      try {
        await editMcp(s, 'flow', m => setBridge(m, 'flow', on, isFlow,
          { type: 'stdio', command: process.execPath, args: [FLOW_BRIDGE], env: {} }));
      } catch (e) { errs.push(`${s}：${e.message}`); }
    }
    try { await flowHooks.setup(on); } catch (e) { errs.push('进展钩子：' + e.message); }
    return { ok: !errs.length, errors: errs, slots: await flowLinkStatus(), note: '已经开着的 Claude 会话要重开才会加载' };
  }
  async function listening(ports) {
    const { listen, listenProblem } = await require('./platform/linux.js').socketListeners(run);
    const tcp = new Set(listen.filter(l => l.protocol === 'TCP').map(l => l.port));
    return Object.fromEntries(ports.map(p => [p, tcp.has(p) ? true : listenProblem ? null : false]));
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
      const out = [], failed = [];
      for (const rel of src.files) {
        const f = path.join(HOME, rel);
        let txt;
        try { txt = await readLogTail(f); }
        catch (e) {
          if (e.code !== 'ENOENT') failed.push(rel);
          continue;
        }
        let ls = lines(txt);
        if (pri) ls = ls.filter((l) => WARN_RE.test(l));
        out.push(`==== ~/${rel} ====`, ...ls.slice(-Math.ceil(n / src.files.length)));
      }
      const note = failed.length ? failed.join('、') + ' 读取失败，请核对文件和权限' : out.length ? '' : '没有日志文件';
      return { lines: out, note };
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
module.exports.updateHealth = updateHealth;
module.exports.networkHealth = networkHealth;
