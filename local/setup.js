'use strict';
// ============================================================================
// 发行版：登录页 + 分步搭建向导的后端（个人版不加载这个文件）
//
// 登录：服务器 IP + 用户名 + 密码（或已有私钥）。密码只留在内存里，用来
//   ① 探测服务器 ② 装本程序自己生成的密钥 ③ 以 root / sudo 跑系统级的几步；
//   退出登录或关掉程序就没了，从不写盘。之后日常连接都用密钥。
//
// 搭建：每一步是 VPS 上的一个脚本（remote/setup/*.sh、remote/install.sh），
//   在 VPS 上脱离 SSH 后台运行、日志写文件，本机 tail 回来显示；网络断了会自动接上，
//   不会因为掉线把装到一半的 apt 打断。
// ============================================================================
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const { sshEnv: cleanSshEnv } = require('../remote/platform/ssh-env.js');
const net = require('net');
const { privateTempDir } = require('./caller-auth.js');
const { endpoint } = require('./host-keys.js');
const { writeText } = require('../remote/jsonfile.js');

// 只测 TCP 能不能连上 SSH 端口（不登录），给服务器列表显示在线 / 延迟
function tcpPing(host, port, timeout = 3500) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const s = net.connect({ host, port: port || 22 });
    const done = (ms) => { s.destroy(); resolve(ms); };
    s.setTimeout(timeout, () => done(null));
    s.once('connect', () => done(Date.now() - t0));
    s.once('error', () => done(null));
  });
}

const q = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'";
const b64 = (s) => Buffer.from(s.replace(/\r\n/g, '\n'), 'utf8').toString('base64');
const stripAnsi = (s) => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\x1b[()][A-Z0-9]/g, '');
const verGe = (v, min) => { const a = String(v || '').split('.').map(Number); const b = min.split('.').map(Number); for (let i = 0; i < 3; i++) { if ((a[i] || 0) !== b[i]) return (a[i] || 0) > b[i]; } return true; };

const STEPS = [
  { id: 'account', title: '工作账号与密钥', admin: true, desc: '在 VPS 上准备一个普通账号（root 登录时默认新建 dev），装上本机自动生成的登录密钥，开 linger 让服务常驻。' },
  { id: 'base', title: '系统组件', admin: true, desc: 'tmux、网页终端 ttyd、fail2ban 防爆破、ffmpeg 等；内存小于 3.5 GB 且没有 swap 时自动加 2 GB swap。约 1～3 分钟。' },
  { id: 'desktop', title: '远程桌面', admin: true, optional: true, desc: 'XFCE 桌面 + TigerVNC + noVNC + 拼音输入法 + Chrome，占 1.5 GB 左右，约 5～10 分钟。不需要远程浏览器可以跳过。' },
  { id: 'console', title: '控制台服务', admin: false, desc: '上传服务端、装 Claude Code / Codex / 工作台（CloudCLI），装成只监听 127.0.0.1 的用户服务。约 2～5 分钟。' },
  { id: 'harden', title: '安全加固', admin: true, optional: true, desc: '自动安全更新、停掉多余服务、fail2ban 惯犯规则、账号目录收紧、限制 SSH 远程转发；可选关闭密码登录。' },
];

module.exports = function setup(ctx) {
  const { ED, hostKeys, getCfg, saveConfig, SSH_BIN, log, json, readBody, setTunnelEnabled } = ctx;
  const KEYGEN = SSH_BIN.replace(/ssh(\.exe)?$/i, (m) => 'ssh-keygen' + (m.toLowerCase().endsWith('.exe') ? '.exe' : ''));
  const ASKPASS = path.join(__dirname, 'askpass.cmd');
  const REMOTE_DIR = path.join(ED.ROOT, 'remote');
  const KEY = ED.KEY_FILE;

  let sess = null; // 当前登录：{ host, port, loginUser, auth, password, keyPath, workUser, probe, probeAt }
  let job = null;  // 当前 / 上一个搭建任务

  // ------------------------------------------------------------------ SSH
  function sshArgs(c) {
    const a = ['-F', hostKeys.config, '-p', String(c.port || 22), '-T',
      '-o', 'ConnectTimeout=25', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=4',
      '-o', 'StrictHostKeyChecking=yes', '-o', 'LogLevel=ERROR'];
    if (c.auth === 'password') {
      a.push('-o', 'PubkeyAuthentication=no', '-o', 'PreferredAuthentications=keyboard-interactive,password',
        '-o', 'NumberOfPasswordPrompts=1', '-o', 'IdentityAgent=none');
    } else {
      a.push('-i', c.keyPath, '-o', 'IdentitiesOnly=yes', '-o', 'PasswordAuthentication=no', '-o', 'KbdInteractiveAuthentication=no');
      if (!c.secret) a.push('-o', 'BatchMode=yes');
    }
    a.push(`${c.user}@${c.host}`);
    return a;
  }
  // ssh 只带白名单环境（12-10 防封 S1）；要密码时再加上自动应答用的几个变量
  function sshEnv(c) {
    const secret = c.auth === 'password' ? c.password : c.secret;
    if (!secret) return cleanSshEnv();
    return cleanSshEnv({ SSH_ASKPASS: ASKPASS, SSH_ASKPASS_REQUIRE: 'force', DISPLAY: process.env.DISPLAY || 'vpsc', VPSC_NODE: process.execPath, VPSC_ASKPASS_SECRET: secret });
  }
  // 跑一条远程命令；onLine 收 stdout 的每一行
  function ssh(c, command, { input = '', onLine, timeout = 0 } = {}) {
    return new Promise((resolve) => {
      const p = spawn(SSH_BIN, [...sshArgs(c), command], { env: sshEnv(c), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      let out = '', err = '', buf = '', timer = null;
      if (timeout) timer = setTimeout(() => { err += '\n(超时)'; try { p.kill(); } catch { /* 已退 */ } }, timeout);
      p.stdout.on('data', (d) => {
        d = String(d); out += d; if (out.length > 4e6) out = out.slice(-2e6);
        if (!onLine) return;
        buf += d; const parts = buf.split('\n'); buf = parts.pop();
        for (const l of parts) onLine(l);
      });
      p.stderr.on('data', (d) => { err = (err + d).slice(-8000); });
      p.on('error', (e) => { err += e.message; });
      p.on('close', (code) => { clearTimeout(timer); if (onLine && buf) onLine(buf); resolve({ code, out, err: err.trim() }); });
      p.stdin.on('error', () => {});
      p.stdin.end(input);
    });
  }
  function sshError(r) {
    const e = r.err || '';
    if (/HOST IDENTIFICATION HAS CHANGED|Host key verification failed/i.test(e)) return { code: 'hostkey', msg: '服务器身份核对失败。请重新查看指纹，在服务商控制台核对后再登录。' };
    if (/Permission denied|Authentication failed|Too many authentication failures/i.test(e)) return { code: 'auth', msg: '用户名或密码不对，或服务器不允许这种登录方式。' };
    if (/Could not resolve hostname/i.test(e)) return { code: 'dns', msg: '找不到这个地址，检查 IP / 域名。' };
    if (/Connection refused/i.test(e)) return { code: 'refused', msg: '服务器拒绝连接：端口不对，或 SSH 服务没开。' };
    if (/timed out|超时|Connection reset|No route/i.test(e)) return { code: 'timeout', msg: '连接超时：检查 IP、端口、服务器防火墙，或本机网络。' };
    return { code: 'other', msg: e.split('\n').filter(Boolean).slice(-2).join(' / ') || `ssh 退出（${r.code}）` };
  }

  const loginConn = () => ({ host: sess.host, port: sess.port, user: sess.loginUser, auth: sess.auth, password: sess.password, keyPath: sess.keyPath, secret: sess.secret });
  const workConn = () => ({ host: sess.host, port: sess.port, user: sess.workUser, auth: 'key', keyPath: KEY });

  // ------------------------------------------------------------------ 密钥
  function ensureKey() {
    return new Promise((resolve, reject) => {
      if (fs.existsSync(KEY) && fs.existsSync(KEY + '.pub')) return resolve();
      fs.mkdirSync(path.dirname(KEY), { recursive: true });
      execFile(KEYGEN, ['-q', '-t', 'ed25519', '-N', '', '-C', `vps-console@${os.hostname()}`, '-f', KEY], { windowsHide: true },
        (err, _o, se) => (err ? reject(new Error('生成密钥失败：' + (se || err.message))) : resolve()));
    });
  }
  const pubLine = () => { try { return fs.readFileSync(KEY + '.pub', 'utf8').trim(); } catch { return ''; } };
  const pubBody = () => pubLine().split(/\s+/)[1] || '';
  const keyFp = () => (pubBody() ? crypto.createHash('sha256').update(pubBody()).digest('hex').slice(0, 16) : '');
  const keygen = (args, secret) => new Promise((resolve) => {
    execFile(KEYGEN, args, { windowsHide: true, env: secret ? { ...process.env, SSH_ASKPASS: ASKPASS, SSH_ASKPASS_REQUIRE: 'force', DISPLAY: process.env.DISPLAY || 'vpsc', VPSC_NODE: process.execPath, VPSC_ASKPASS_SECRET: secret } : process.env },
      (err, out, se) => resolve({ ok: !err, out: String(out || ''), err: String(se || (err && err.message) || '').trim() }));
  });
  const stamp = () => { const d = new Date(); const p = (x) => String(x).padStart(2, '0'); return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`; };
  // 当前密钥有没有备份过（换过密钥就要重新备份）
  const backupOk = () => { const b = getCfg().keyBackup; return Boolean(b && b.fp && b.fp === keyFp()); };

  function copyPrivateKey(src, dst) {
    fs.writeFileSync(dst, fs.readFileSync(src), { flag: 'wx', mode: 0o600 }); // guard:ok 单次导出的私钥副本，专用私有目录内用 wx 防覆盖，失败连同本次目录一起清理
    // Windows 的访问控制由目录 ACL 决定；在支持 Unix 权限的系统上必须收紧成功。
    try { fs.chmodSync(dst, 0o600); } catch (e) { if (process.platform !== 'win32') throw e; }
  }
  // 备份：私钥 + 公钥 + 服务器列表 + 说明，放到「文档」下的独立目录。
  async function exportKey(passphrase) {
    await ensureKey();
    const root = process.env.VPSC_BACKUP_DIR || path.join(os.homedir(), 'Documents', 'VPS控制台密钥备份');
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    // mkdtemp 独占创建 0700 目录，同一秒发起的备份和失败清理也不会碰到另一份。
    const dir = privateTempDir(path.join(root, stamp() + '-'));
    const dst = path.join(dir, 'id_ed25519');
    try {
      if (passphrase) {
        fs.mkdirSync(ED.STATE_DIR, { recursive: true, mode: 0o700 });
        const work = privateTempDir(path.join(ED.STATE_DIR, 'key-export-'));
        try {
          // 文档目录可能被同步。只在程序私有目录给副本加密，成功后才跨盘复制出去。
          const staged = path.join(work, 'id_ed25519');
          copyPrivateKey(KEY, staged);
          const r = await keygen(['-q', '-p', '-f', staged, '-P', '', '-N', passphrase]);
          if (!r.ok) throw new Error('给备份加口令失败：' + String(r.err || '').split(passphrase).join('***'));
          copyPrivateKey(staged, dst);
        } finally { fs.rmSync(work, { recursive: true, force: true }); }
      } else {
        copyPrivateKey(KEY, dst);
      }
      fs.copyFileSync(KEY + '.pub', dst + '.pub');
      const list = profiles().map((x) => `  ${x.label || x.host}    ${x.user}@${x.host}:${x.port || 22}`).join('\r\n') || '  （还没有）';
      fs.writeFileSync(path.join(dir, '说明.txt'), [ // guard:ok 本次密钥备份随附的说明，写入新建的独立目录，失败整份备份清理
        'VPS 控制台 登录密钥备份', `备份时间：${new Date().toLocaleString('zh-CN')}`, `密钥指纹：${keyFp()}`, `口令保护：${passphrase ? '有（恢复时要输入备份口令）' : '没有（请把这个文件夹放在安全的地方）'}`, '',
        '用这把密钥能登录的服务器：', list, '',
        '换电脑 / 重装后怎么恢复：',
        '  1. 装好 VPS 控制台，打开登录页，选「已有私钥」',
        '  2. 填服务器地址和用户名，私钥文件选这里的 id_ed25519，口令填备份口令',
        '  3. 勾上「设为本机密钥」再登录，以后就和原来一样直接点「进入」', '',
        '注意：有这个文件的人就能登录你的服务器。不要发给别人、不要传到网盘公开目录。', '',
      ].join('\r\n'), 'utf8');
      saveConfig({ keyBackup: { at: Date.now(), fp: keyFp(), dir, protected: Boolean(passphrase) } });
      log('密钥：已备份到', dir);
      return dir;
    } catch (e) {
      fs.rmSync(dir, { recursive: true, force: true });
      throw e;
    }
  }
  // 恢复：把登录用的那把私钥设为本机密钥（去掉口令，日常隧道要免交互）；原来的本机密钥改名留底
  async function adoptKey(src, secret) {
    const tmp = KEY + '.adopt';
    fs.copyFileSync(src, tmp);
    if (secret) {
      const r = await keygen(['-q', '-p', '-f', tmp, '-P', secret, '-N', '']);
      if (!r.ok) { fs.rmSync(tmp, { force: true }); throw new Error('解开私钥口令失败：' + r.err); }
    }
    const pub = await keygen(['-y', '-f', tmp]);
    if (!pub.ok || !/^ssh-/.test(pub.out)) { fs.rmSync(tmp, { force: true }); throw new Error('读不出公钥：' + pub.err); }
    if (fs.existsSync(KEY)) {
      const same = pubBody() && pub.out.split(/\s+/)[1] === pubBody();
      if (same) { fs.rmSync(tmp, { force: true }); return false; }
      const bak = `${KEY}.old-${stamp()}`;
      fs.renameSync(KEY, bak); try { fs.renameSync(KEY + '.pub', bak + '.pub'); } catch { /* 没有 */ }
      log('密钥：原本机密钥改名为', bak);
    }
    fs.renameSync(tmp, KEY);
    if (!writeText(KEY + '.pub', pub.out.trim() + '\n', { preserveMode: true })) throw new Error('本机公钥保存失败');
    // 从备份恢复的，就算已经备份过
    saveConfig({ keyBackup: { at: Date.now(), fp: keyFp(), dir: path.dirname(src), protected: Boolean(secret), restored: true } });
    log('密钥：已从', src, '恢复为本机密钥');
    return true;
  }

  // ------------------------------------------------------------------ 探测
  const remoteFile = (rel) => fs.readFileSync(path.join(REMOTE_DIR, rel), 'utf8').replace(/\r\n/g, '\n');
  async function probe(conn, workUser) {
    const r = await ssh(conn, `bash -s -- ${q(workUser || '')} ${q(pubBody())}`, { input: remoteFile('setup/probe.sh'), timeout: 60e3 });
    const line = r.out.trim().split('\n').pop() || '';
    try { return { ok: true, probe: JSON.parse(line) }; } catch { return { ok: false, ...(r.code ? sshError(r) : { code: 'probe', msg: '探测脚本没有返回结果：' + (r.err || line).slice(0, 300) }) }; }
  }
  async function reprobe() {
    if (!sess) return null;
    // 密钥已装好就用密钥看（不依赖密码会话）；root 登录时用 root 看得更全
    const useWork = sess.probe && sess.probe.keyOk && !sess.probe.isRoot;
    const r = await probe(useWork ? workConn() : loginConn(), sess.workUser);
    if (r.ok) { sess.probe = r.probe; sess.probeAt = Date.now(); }
    return r;
  }

  function stepStatus(id, p) {
    if (!p) return 'unknown';
    switch (id) {
      case 'account': return p.wuExists && p.keyOk && p.linger ? 'done' : 'todo';
      case 'base': return verGe(p.ttyd, '1.7.0') && p.tmux && p.python3 && p.curl && p.fail2ban ? 'done' : 'todo';
      case 'desktop': return p.xvnc && p.xfce && p.chrome && p.novnc && p.websockify ? 'done' : 'todo';
      case 'console': return p.console && p.build === ED.REMOTE_BUILD ? 'done' : p.console ? 'update' : 'todo';
      case 'harden': return p.hardened ? 'done' : 'todo';
      default: return 'unknown';
    }
  }
  function compat(p) {
    const out = [];
    if (!p) return out;
    if (!p.apt || !p.systemd) out.push({ level: 'bad', text: `只支持 Debian / Ubuntu（apt + systemd），这台是 ${p.osName}` });
    if (!['x86_64', 'aarch64'].includes(p.arch)) out.push({ level: 'bad', text: `不支持的 CPU 架构 ${p.arch}` });
    else if (p.arch === 'aarch64') out.push({ level: 'warn', text: 'ARM 服务器：Chrome 没有 ARM 版，远程桌面里要自己换 chromium' });
    if (p.memMB && p.memMB < 1800) out.push({ level: 'warn', text: `内存只有 ${p.memMB} MB：远程桌面 + 工作台同时开会很吃紧（系统组件一步会加 swap）` });
    if (p.diskFreeGB < 6) out.push({ level: 'warn', text: `磁盘只剩 ${p.diskFreeGB} GB：全部装完大约要 4 GB` });
    if (!p.isRoot && !p.sudoGroup && !p.sudoNoPass) out.push({ level: 'warn', text: `${p.me} 没有 sudo 权限：系统级的几步做不了，只能部署控制台服务（需要管理员先装好组件）` });
    return out;
  }
  function canAdmin() {
    if (!sess || !sess.probe) return { ok: false, why: '还没登录' };
    const p = sess.probe;
    if (p.isRoot) return { ok: true, mode: 'root' };
    if (p.sudoNoPass) return { ok: true, mode: 'sudo-n' };
    if (sess.auth === 'password' && sess.password && p.sudoGroup) return { ok: true, mode: 'sudo-pass' };
    return { ok: false, why: p.sudoGroup ? '这一步要管理员权限：请用密码重新登录（密码只用于 sudo，不保存）' : `${p.me} 没有 sudo 权限，请用 root 或有 sudo 的账号登录` };
  }

  // ------------------------------------------------------------------ 远程后台任务
  // 脚本在 VPS 上脱离 SSH 运行（setsid / sudo -b），输出写 /tmp/vpsc-setup-<id>/log，本机 tail 回来；
  // SSH 断了就从断点接着 tail，脚本不受影响
  function launchCmd(mode, dir, script, args, env) {
    const envs = Object.entries(env || {}).map(([k, v]) => `${k}=${q(v)}`).join(' ');
    const W = `echo $$ > ${dir}/pid; ${envs} bash ${dir}/s.sh ${args.map(q).join(' ')} > ${dir}/log 2>&1 </dev/null; echo "__VPSC_EXIT__ $?" >> ${dir}/log`;
    let launch;
    if (mode === 'sudo-pass') launch = `sudo -S -p '' -b bash -c ${q(W)} || { echo "__VPSC_EXIT__ sudo"; exit 1; }`;
    else if (mode === 'sudo-n') launch = `sudo -n -b bash -c ${q(W)} || { echo "__VPSC_EXIT__ sudo"; exit 1; }`;
    // 多套一层子 shell：脚本的父进程马上退出，交给 init 收尸；否则后面 exec 的 tail 成了它的父进程，
    // 脚本结束后变成僵尸，tail --pid 永远等不到它退出
    else launch = `( setsid bash -c ${q(W)} >/dev/null 2>&1 </dev/null & )`;
    return [
      `d=${dir}; rm -rf "$d"; mkdir -p "$d" && chmod 755 "$d" && echo ${b64(script)} | base64 -d > "$d/s.sh" || { echo "__VPSC_EXIT__ prep"; exit 1; }`,
      launch,
      'for i in $(seq 150); do [ -s "$d/pid" ] && break; sleep 0.2; done',
      '[ -s "$d/pid" ] || { echo "__VPSC_EXIT__ nostart"; exit 1; }',
      'exec tail -n +1 -F --pid="$(cat "$d/pid")" "$d/log" 2>/dev/null',
    ].join('\n');
  }
  const attachCmd = (dir, from) => `d=${dir}; [ -d "$d" ] || { echo "__VPSC_EXIT__ lost"; exit 1; }; for i in $(seq 50); do [ -f "$d/log" ] && break; sleep 0.2; done; [ -f "$d/log" ] || { echo "__VPSC_EXIT__ nostart"; exit 1; }; p=$(cat "$d/pid" 2>/dev/null); if [ -n "$p" ]; then exec tail -n +${from} -F --pid="$p" "$d/log" 2>/dev/null; else tail -n +${from} "$d/log"; fi`;

  async function remoteJob(conn, mode, script, args, env, firstTimeout = 0) {
    const dir = `/tmp/vpsc-setup-${crypto.randomBytes(5).toString('hex')}`;
    let seen = 0, exit = null;
    const onLine = (l) => {
      const m = /^__VPSC_EXIT__ (\S+)/.exec(l);
      if (m) { exit = m[1]; return; }
      seen++; addLine(l);
    };
    const input = mode === 'sudo-pass' ? sess.password + '\n' : '';
    let r = await ssh(conn, launchCmd(mode, dir, script, args, env), { input, onLine, timeout: firstTimeout });
    for (let i = 0; exit === null && i < 8; i++) {
      if (job.cancel) break;
      addLine(`…连接断了（${sshError(r).msg}），${i < 1 ? 3 : 8} 秒后接着看日志（VPS 上的任务不受影响）`, 'muted');
      await new Promise((res) => setTimeout(res, i < 1 ? 3000 : 8000));
      r = await ssh(conn, attachCmd(dir, seen + 1), { onLine });
    }
    if (exit === null) throw new Error('一直连不上，任务可能还在 VPS 上跑；稍后重新登录再看');
    if (exit === 'sudo') throw new Error('sudo 失败：密码不对，或这个账号不能 sudo');
    if (exit === 'nostart' || exit === 'prep' || exit === 'lost') throw new Error('脚本没能在 VPS 上启动（' + exit + '）');
    if (exit !== '0') throw new Error(`脚本出错退出（${exit}），看上面最后几行`);
    // 清理也可能用本次登录的密码；等 SSH 退出后才允许下一次换指纹。
    await ssh(conn, `rm -rf ${dir}`, { timeout: 30000 }).catch(() => {});
  }

  function addLine(l, cls) {
    if (!job) return;
    l = stripAnsi(String(l)).split('\r').filter(Boolean).pop() || '';
    if (!l.trim() && job.lines.length && !job.lines[job.lines.length - 1].t.trim()) return;
    job.lines.push({ t: l.slice(0, 600), c: cls || (/^!!/.test(l) ? 'bad' : /^== /.test(l) ? 'head' : '') });
    if (job.lines.length > 3000) { job.lines.splice(0, 500); job.base += 500; }
  }

  // ------------------------------------------------------------------ 各步骤
  async function runAccount(o) {
    await ensureKey();
    const wu = String(o.workUser || sess.workUser || '').trim();
    if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(wu)) throw new Error('账号名只能用小写字母、数字、- 和 _，且以字母开头');
    if (wu === 'root') throw new Error('工作账号不能是 root（Claude Code 在 root 下不能跳过权限确认）；root 登录时会新建一个普通账号');
    sess.workUser = wu;
    const adm = canAdmin();
    if (adm.ok) {
      addLine(`== 以 ${adm.mode === 'root' ? 'root' : sess.loginUser + '（sudo）'} 身份运行`, 'head');
      await remoteJob(loginConn(), adm.mode, remoteFile('setup/sys.sh'), ['account', wu, o.nopass === true ? '1' : '0', pubLine()]);
    } else if (wu === sess.loginUser) {
      addLine('== 没有管理员权限：只把密钥装进自己的 ~/.ssh（不能开 linger，断开 SSH 后服务可能停）', 'head');
      const r = await ssh(loginConn(), `umask 077; mkdir -p ~/.ssh; grep -qF ${q(pubBody())} ~/.ssh/authorized_keys 2>/dev/null || echo ${q(pubLine())} >> ~/.ssh/authorized_keys; echo ok`);
      if (!/ok/.test(r.out)) throw new Error('装密钥失败：' + sshError(r).msg);
    } else throw new Error(adm.why);
    addLine('== 用新密钥登录验证', 'head');
    const t = await ssh(workConn(), 'echo vpsc-key-ok; id', { timeout: 60e3 });
    if (!/vpsc-key-ok/.test(t.out)) throw new Error('密钥登录不成功：' + sshError(t).msg);
    addLine(t.out.trim().split('\n').pop());
    addLine(`密钥保存在本机 ${KEY}（设置页可以打开所在文件夹备份）`);
    saveProfile({ deployed: false });
  }
  async function runAdminScript(args) {
    const adm = canAdmin();
    if (!adm.ok) throw new Error(adm.why);
    await remoteJob(loginConn(), adm.mode, remoteFile('setup/sys.sh'), args);
  }
  function uploadScript() {
    const files = [];
    const walk = (d, rel) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const r = rel ? rel + '/' + e.name : e.name;
        if (e.isDirectory()) walk(path.join(d, e.name), r); else files.push(r);
      }
    };
    walk(REMOTE_DIR, '');
    const dirs = new Set(files.map(f => path.posix.dirname(f)));
    const lines = ['set -e', 'umask 022', 'A="$HOME/vps-console"', ...[...dirs].map(d => `mkdir -p "$A"/${q(d)}`)];
    for (const f of files) {
      const bytes = f.startsWith('plugins/') ? fs.readFileSync(path.join(REMOTE_DIR, f)) : Buffer.from(remoteFile(f), 'utf8');
      const body = bytes.toString('base64').replace(/.{1,76}/g, '$&\n');
      const target = '"$A"/' + q(f);
      lines.push(`base64 -d > ${target}.vpsc-new <<'__VPSC_EOF__'`, body.trimEnd(), '__VPSC_EOF__', `mv -f ${target}.vpsc-new ${target}`);
    }
    lines.push('chmod 755 "$A"/*.sh "$A"/setup/*.sh "$A/agent.js"', `echo "已上传 ${files.length} 个文件"`);
    return lines.join('\n') + '\n';
  }
  async function runConsole(o) {
    const p = sess.probe || {};
    if (!p.keyOk) throw new Error('先完成「工作账号与密钥」');
    addLine('== 上传服务端到 ~/vps-console', 'head');
    const up = await ssh(workConn(), 'bash -s', { input: uploadScript(), onLine: (l) => addLine(l), timeout: 300e3 });
    if (up.code !== 0) throw new Error('上传失败：' + sshError(up).msg);
    const env = {
      VPSC_BUILD: ED.REMOTE_BUILD,
      VPSC_WANT_CLAUDE: o.claude === false ? '0' : '1',
      VPSC_SKIP_CLOUDCLI: o.workbench === false ? '1' : '',
      VPSC_SKIP_CODEX: o.codex === false ? '1' : '',
      VPSC_SKIP_DESKTOP: p.xvnc ? '' : '1',
      VPSC_NO_SUDO: p.wuSudoNoPass ? '' : '1',
    };
    await remoteJob(workConn(), 'user', remoteFile('setup/console.sh'), [], env);
  }
  async function runHarden(o) {
    const opts = ['updates', 'services', 'recidive', 'perms', 'bridge'].filter((k) => o[k] !== false);
    if (o.nopass === true) {
      if (!backupOk()) throw new Error('关闭密码登录前要先备份本机密钥（点「备份密钥」），否则这台电脑出问题就进不去服务器了。');
      addLine('== 关闭密码登录前，先确认密钥能登录', 'head');
      const t = await ssh(workConn(), 'echo vpsc-key-ok', { timeout: 60e3 });
      if (!/vpsc-key-ok/.test(t.out)) throw new Error('密钥登录不成功，为防止把自己锁在外面，不关闭密码登录：' + sshError(t).msg);
      addLine('密钥登录正常');
      opts.push('nopass');
    }
    await runAdminScript(['harden', sess.workUser, ...opts]);
  }
  const RUN = {
    account: runAccount,
    base: () => runAdminScript(['base']),
    desktop: () => runAdminScript(['desktop']),
    console: runConsole,
    harden: runHarden,
  };
  // 开发自检（只在 VPSC_SETUP_SELFTEST=1 时有）：用无害脚本测后台运行、sudo、断线续看，不改服务器
  if (process.env.VPSC_SETUP_SELFTEST === '1') {
    STEPS.push({ id: 'selftest', title: '自检', admin: false, optional: true, desc: '开发用' });
    RUN.selftest = (o) => remoteJob(loginConn(), o.mode || 'user',
      'echo "== 自检 $(id -un) uid=$(id -u) 参数=$*"; for i in 1 2 3 4 5; do echo "第 $i 行"; sleep 1; done; [ "${1:-}" = fail ] && exit 3; echo 结束',
      [o.fail ? 'fail' : 'ok'], { X: "a'b c" }, o.drop ? 7000 : 0);
  }

  async function startJob(step, opts) {
    if (job && !job.done) throw new Error('上一步还在进行');
    const def = STEPS.find((s) => s.id === step);
    if (!def) throw new Error('没有这一步');
    job = { id: crypto.randomBytes(4).toString('hex'), step, title: def.title, lines: [], base: 0, done: false, ok: false, error: '', startedAt: Date.now(), endedAt: 0 };
    log('搭建：开始', step);
    (async () => {
      try {
        await RUN[step](opts || {});
        addLine('== 重新检查服务器状态', 'head');
        await reprobe();
        job.ok = true;
        addLine(`✓ ${def.title} 完成`, 'ok');
      } catch (e) {
        job.error = e.message;
        addLine('✗ ' + e.message, 'bad');
        await reprobe().catch(() => {});
      } finally {
        job.done = true; job.endedAt = Date.now();
        log('搭建：结束', step, job.ok ? 'ok' : job.error);
      }
    })();
    return job.id;
  }

  // ------------------------------------------------------------------ 已保存的服务器
  const profiles = () => (getCfg().profiles || []);
  const pid = (host, port, user) => crypto.createHash('sha1').update(`${user}@${host}:${port}`).digest('hex').slice(0, 10);
  function saveProfile(patch) {
    const id = pid(sess.host, sess.port, sess.workUser);
    const list = profiles().filter((x) => x.id !== id);
    const old = profiles().find((x) => x.id === id) || {};
    list.unshift({ ...old, id, host: sess.host, port: sess.port, user: sess.workUser, label: old.label || sess.label || sess.host, lastUsed: Date.now(), ...patch });
    saveConfig({ profiles: list.slice(0, 20) });
    return id;
  }
  async function enterConsole() {
    const id = saveProfile({ deployed: true });
    saveConfig({ host: sess.host, port: sess.port, user: sess.workUser, identityFile: KEY, current: id });
    await setTunnelEnabled(true, sess.fingerprint);
  }

  function info() {
    const p = sess && sess.probe;
    return {
      edition: ED.EDITION, appVersion: ED.APP_VERSION, remoteBuild: ED.REMOTE_BUILD,
      keyExists: fs.existsSync(KEY), keyFile: KEY, dataDir: ED.DATA_DIR, keyFp: keyFp(),
      keyBackup: getCfg().keyBackup || null, keyBackupOk: backupOk(),
      profiles: profiles().map((x) => x.label || x.host), current: getCfg().current || null,
      session: sess ? {
        host: sess.host, port: sess.port, loginUser: sess.loginUser, auth: sess.auth, hasPassword: Boolean(sess.password),
        fingerprint: sess.fingerprint, workUser: sess.workUser, probe: p, probeAt: sess.probeAt, label: sess.label,
      } : null,
      admin: sess ? canAdmin() : null,
      compat: compat(p),
      steps: STEPS.map((s) => ({ ...s, status: stepStatus(s.id, p) })),
      job: job ? { id: job.id, step: job.step, title: job.title, done: job.done, ok: job.ok, error: job.error, total: job.base + job.lines.length, startedAt: job.startedAt, endedAt: job.endedAt } : null,
    };
  }

  // ------------------------------------------------------------------ 接口
  // 两种入口共用一个计数器，改用户名或服务器不能绕开退避。并发请求也只能启动一次 SSH 探测。
  let mutating = false;
  const failures = new Map();
  const attempts = [];
  const windowMs = 60000;
  const handle = async function handle(p, req, res, u) {
    if (!p.startsWith('/api/setup/')) return false;
    const M = req.method;
    const attempt = M === 'POST' && ['/api/setup/login', '/api/setup/enter'].includes(p);
    const write = M === 'POST';
    if (write && mutating) { json(res, 409, { error: '正在处理服务器操作，请稍候' }); return true; }
    const source = req.socket?.remoteAddress || 'local';
    if (attempt) {
      const now = Date.now();
      for (const [addr, f] of failures) if (f.at + windowMs <= now) failures.delete(addr);
      while (attempts.length && attempts[0].at + windowMs <= now) attempts.shift();
      const own = attempts.filter((a) => a.source === source);
      const failed = attempts.filter((a) => a.failed);
      const retryAt = Math.max(failures.get(source)?.until || 0,
        own.length >= 20 ? own[0].at + windowMs : 0, attempts.length >= 60 ? attempts[0].at + windowMs : 0,
        failed.length >= 10 ? failed[0].at + windowMs : 0);
      if (now < retryAt) {
        const seconds = Math.ceil((retryAt - now) / 1000);
        res.setHeader('retry-after', seconds);
        json(res, 429, { error: `登录尝试过多，请在 ${seconds} 秒后重试` });
        return true;
      }
    }
    if (write) mutating = true;
    const send = (code, body, failedProbe = false) => {
      if (attempt) {
        const at = Date.now();
        // 核指纹等前置步骤也计入请求上限，但只有实际失败才触发退避。
        const failed = code !== 200 && (code !== 409 || failedProbe);
        attempts.push({ source, at, failed });
        if (code === 200) failures.delete(source);
        if (failed) {
          const count = (failures.get(source)?.count || 0) + 1;
          failures.set(source, { count, at, until: at + (count >= 5 ? windowMs : 1000 * 2 ** (count - 1)) });
        }
      }
      json(res, code, body); return true;
    };
    try {
      if (p === '/api/setup/info' && M === 'GET') return send(200, info());

      if (p === '/api/setup/job' && M === 'GET') {
        if (!job) return send(200, { job: null });
        const since = Math.max(0, Number(u.searchParams.get('since') || 0) - job.base);
        return send(200, { job: info().job, base: job.base, from: job.base + since, lines: job.lines.slice(since) });
      }

      if (p === '/api/setup/login' && M === 'POST') {
        if (job && !job.done) return send(409, { error: '搭建任务还在进行，等它结束再换服务器' });
        const b = await readBody(req);
        const { host, port } = endpoint(b.host, b.port);
        const user = String(b.user || '').trim() || 'root';
        if (!/^[A-Za-z0-9._][A-Za-z0-9._-]*$/.test(user)) return send(400, { error: '用户名不对' });
        const fingerprint = hostKeys.lookup(host, port)?.fp;
        if (!fingerprint || fingerprint !== b.fingerprint) return send(409, { code: 'hostkey', error: '请先核对这台服务器的指纹。' });
        const c = { host, port, user };
        if (b.keyPath) Object.assign(c, { auth: 'key', keyPath: String(b.keyPath).trim().replace(/^"|"$/g, ''), secret: b.password ? String(b.password) : '' });
        else { if (!b.password) return send(400, { error: '请输入密码' }); Object.assign(c, { auth: 'password', password: String(b.password) }); }
        if (c.auth === 'key' && !fs.existsSync(c.keyPath)) return send(400, { error: '找不到私钥文件：' + c.keyPath });
        await ensureKey();
        const wuGuess = user === 'root' ? (b.workUser || 'dev') : user;
        const r = await probe(c, wuGuess);
        if (!r.ok) return send(r.code === 'hostkey' ? 409 : 401, { error: r.msg, code: r.code }, true);
        await setTunnelEnabled(false);
        ctx.renewCaller(req, res);
        sess = { host, port, fingerprint, loginUser: user, auth: c.auth, password: c.password, keyPath: c.keyPath, secret: c.secret, workUser: wuGuess, probe: r.probe, probeAt: Date.now(), label: String(b.label || '').trim() || host };
        // 从备份恢复：登录成功后把这把私钥设为本机密钥，再看一遍（这时「密钥已装好」才准）
        if (c.auth === 'key' && b.adopt) { if (await adoptKey(c.keyPath, c.secret)) await reprobe(); }
        log('登录：', `${user}@${host}:${port}`, c.auth);
        return send(200, info());
      }

      if (p === '/api/setup/enter' && M === 'POST') {
        if (job && !job.done) return send(409, { error: '搭建任务还在进行' });
        const b = await readBody(req);
        const pr = profiles().find((x) => x.id === b.id);
        if (!pr) return send(404, { error: '没有这台服务器' });
        const { host, port } = endpoint(pr.host, pr.port);
        const fingerprint = hostKeys.lookup(host, port)?.fp;
        if (!fingerprint) return send(409, { code: 'hostkey', error: '请先到登录页核对这台服务器的指纹。' });
        if (!fs.existsSync(KEY)) return send(400, { error: '本机密钥不见了，请用密码重新登录', code: 'key' });
        // 先探一下端口，连不上就几秒内说清楚（不用等 ssh 25 秒超时，也不动当前连接）
        if (await tcpPing(host, port, 6000) == null) return send(502, { error: `连不上 ${pr.label || pr.host}（${pr.host}:${pr.port || 22}）：服务器关机、IP 变了、防火墙挡了，或本机网络不通。`, code: 'timeout' });
        const c = { host, port, user: pr.user, auth: 'key', keyPath: KEY };
        const r = await probe(c, pr.user);
        if (!r.ok) return send(r.code === 'hostkey' ? 409 : 401, { error: r.msg + (r.code === 'auth' ? '（密钥被服务器拒绝了，请用密码重新登录）' : ''), code: r.code === 'auth' ? 'key' : r.code }, true);
        await setTunnelEnabled(false);
        ctx.renewCaller(req, res);
        sess = { host, port, fingerprint, loginUser: pr.user, auth: 'key', keyPath: KEY, workUser: pr.user, probe: r.probe, probeAt: Date.now(), label: pr.label };
        const st = stepStatus('console', r.probe);
        if (st === 'done' || (st === 'update' && b.force)) { await enterConsole(); return send(200, { go: '/' }); }
        return send(200, { go: '/setup.html', reason: st });
      }

      if (p === '/api/setup/servers' && M === 'GET') {
        const list = profiles();
        const login = u.searchParams.get('view') === 'login';
        const ms = login ? [] : await Promise.all(list.map((x) => tcpPing(x.host, x.port)));
        return send(200, { current: getCfg().current || null, servers: list.map((x, i) => ({
          id: x.id, label: x.label || x.host, ...(login ? { host: x.host, port: x.port || 22, user: x.user,
            deployed: Boolean(x.deployed), lastUsed: x.lastUsed } : { ms: ms[i] }),
        })) });
      }
      if (p === '/api/setup/run' && M === 'POST') {
        if (!sess) return send(401, { error: '还没登录' });
        const b = await readBody(req);
        return send(200, { id: await startJob(b.step, b.opts) });
      }
      if (p === '/api/setup/cancel' && M === 'POST') { if (job) job.cancel = true; return send(200, { ok: true }); }

      if (p === '/api/setup/reprobe' && M === 'POST') {
        if (!sess) return send(401, { error: '还没登录' });
        const r = await reprobe();
        return r.ok ? send(200, info()) : send(502, { error: r.msg, code: r.code });
      }
      if (p === '/api/setup/workuser' && M === 'POST') {
        if (!sess) return send(401, { error: '还没登录' });
        const b = await readBody(req);
        const wu = String(b.workUser || '').trim();
        if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(wu) || wu === 'root') return send(400, { error: '账号名不对（小写字母开头，不能是 root）' });
        sess.workUser = wu;
        const r = await reprobe();
        return r.ok ? send(200, info()) : send(502, { error: r.msg, code: r.code });
      }
      if (p === '/api/setup/finish' && M === 'POST') {
        if (!sess || !sess.probe) return send(401, { error: '还没登录' });
        const pr = sess.probe;
        if (!pr.keyOk) return send(400, { error: '密钥还没装好' });
        if (!pr.console) return send(400, { error: '控制台服务还没部署' });
        if (ctx.isEntered()) { await setTunnelEnabled(false); ctx.renewCaller(req, res); }
        await enterConsole();
        return send(200, { go: '/' });
      }
      if (p === '/api/setup/logout' && M === 'POST') {
        if (job && !job.done) return send(409, { error: '搭建任务还在进行' });
        await setTunnelEnabled(false);
        sess = null; ctx.renewCaller(req, res);
        saveConfig({ current: null });
        return send(200, { ok: true });
      }
      if (p === '/api/setup/profile/remove' && M === 'POST') {
        const b = await readBody(req);
        saveConfig({ profiles: profiles().filter((x) => x.id !== b.id) });
        return send(200, { ok: true });
      }
      if (p === '/api/setup/profile/rename' && M === 'POST') {
        const b = await readBody(req);
        saveConfig({ profiles: profiles().map((x) => (x.id === b.id ? { ...x, label: String(b.label || '').trim().slice(0, 40) || x.host } : x)) });
        return send(200, { ok: true });
      }
      if (p === '/api/setup/hostkey/check' && M === 'POST') {
        const b = await readBody(req);
        return send(200, await hostKeys.scan(endpoint(b.host, b.port)));
      }
      if (p === '/api/setup/hostkey/confirm' && M === 'POST') {
        if (job && !job.done) return send(409, { error: '搭建任务还在进行，请等它结束再确认指纹。' });
        const b = await readBody(req);
        const { name } = endpoint(b.host, b.port);
        const fingerprint = hostKeys.confirm(name, b.token);
        if (!fingerprint) return send(409, { error: '这次核对已失效，请重新查看指纹。' });
        // 换了主机就要重新登录，旧会话里的管理员密码不能用于刚确认的新主机。
        if (sess && endpoint(sess.host, sess.port).name === name && sess.fingerprint !== fingerprint) {
          sess = null;
          await setTunnelEnabled(false);
          ctx.renewCaller(req, res);
        }
        return send(200, { fingerprint });
      }
      if (p === '/api/setup/key/export' && M === 'POST') {
        const b = await readBody(req);
        const pass = String(b.passphrase || '');
        if (pass && pass.length < 6) return send(400, { error: '备份口令至少 6 位（或者留空不设）' });
        const dir = await exportKey(pass);
        spawn('explorer.exe', [dir], { detached: true, stdio: 'ignore' }).unref(); // guard:ok 图形程序：资源管理器
        return send(200, { ok: true, dir, info: info() });
      }
      if (p === '/api/setup/key/show' && M === 'POST') {
        await ensureKey();
        spawn('explorer.exe', [`/select,${KEY}`], { detached: true, stdio: 'ignore' }).unref(); // guard:ok 图形程序：资源管理器
        return send(200, { ok: true, pub: pubLine() });
      }
      return false;
    } catch (e) {
      return send(e instanceof RangeError ? 400 : 500, { error: e.message });
    } finally { if (write) mutating = false; }
  };
  // 开发自检用：不经服务器直接测密钥备份 / 恢复和程序上传脚本
  if (process.env.VPSC_SETUP_SELFTEST === '1') handle._t = { exportKey, adoptKey, keyFp, backupOk, ensureKey, uploadScript };
  return handle;
};
