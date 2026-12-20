'use strict';
const { capsOf } = require('../remote/executor-caps.js');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const platform = require('../remote/platform/index.js');
const proto = require('../remote/node-proto.js');
const { readJson, writeJson } = require('../remote/jsonfile.js');
const settings = require('./node-config.js');
const slotProxy = require('./slot-proxy.js');
const { probe, executorEnv } = require('./node-executor.js');
const { alive, pidOf } = require('./node-agent.js');
const { PS_EXE } = require('./win-ps.js');

function gatewayState(dir, st = readJson(path.join(dir, 'node-status.json'), {}), pid = pidOf(dir), running = alive(pid)) {
  const configured = fs.existsSync(path.join(platform.nodeGatewayDir(dir), 'gateway.json'));
  return !configured ? { state: 'unconfigured' } : running && st.gatewayPid === pid && st.gateway?.state === 'running' &&
    Number.isInteger(st.gateway.port) && st.gateway.port > 0 && st.gateway.port <= 65535 ?
    { state: 'running', port: st.gateway.port } : { state: 'error' };
}
// 主页「添加本地项目」：弹 Windows 自带的选文件夹窗口（新式 IFileOpenDialog，不是老的树形框），只回选中的路径。
// 脚本走 -EncodedCommand（UTF-16），中文标题和路径不受控制台代码页影响；挂在置顶的隐形小窗下，并先把小窗推到前台，弹出来不会被窗口盖住。
const PICK_PS = `$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms
Add-Type -TypeDefinition @"
using System; using System.Runtime.InteropServices;
public static class VpscPickDir {
  [ComImport, Guid("DC1C5A9C-E88A-4dde-A5A1-60F82A20AEF7")] class FileOpenDialog {}
  [ComImport, Guid("42f85136-db7e-439c-85f1-e4075d135fc8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IFileOpenDialog {
    [PreserveSig] int Show(IntPtr parent);
    void SetFileTypes(); void SetFileTypeIndex(); void GetFileTypeIndex(); void Advise(); void Unadvise();
    void SetOptions(uint fos); void GetOptions(out uint fos);
    void SetDefaultFolder(); void SetFolder(); void GetFolder(); void GetCurrentSelection(); void SetFileName(); void GetFileName();
    void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string title);
    void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string label);
    void SetFileNameLabel(); void GetResult(out IShellItem item);
  }
  [ComImport, Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IShellItem { void BindToHandler(); void GetParent(); void GetDisplayName(uint sigdn, [MarshalAs(UnmanagedType.LPWStr)] out string name); }
  public static string Pick(IntPtr owner, string title, string ok) {
    var d = (IFileOpenDialog)new FileOpenDialog();
    uint o; d.GetOptions(out o); d.SetOptions(o | 0x20 | 0x40);
    d.SetTitle(title); d.SetOkButtonLabel(ok);
    if (d.Show(owner) != 0) return null;
    IShellItem it; d.GetResult(out it); string p; it.GetDisplayName(0x80058000, out p); return p;
  }
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, IntPtr pid);
  [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] static extern bool AttachThreadInput(uint a, uint b, bool on);
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr h);
  // 前台锁：本机节点起的进程和前台窗口没关系，Activate 会被系统忽略，弹窗落到回环窗口下面。
  // 临时挂到前台窗口（刚点按钮的回环）的输入线程上再抢前台，马上解开；不拿回环窗口当父窗口（会把它禁用，进程被杀就一直点不动）。
  public static void Raise(IntPtr me) {
    IntPtr fg = GetForegroundWindow();
    uint other = fg == IntPtr.Zero ? 0 : GetWindowThreadProcessId(fg, IntPtr.Zero), self = GetCurrentThreadId();
    bool joined = other != 0 && other != self && AttachThreadInput(self, other, true);
    try { BringWindowToTop(me); SetForegroundWindow(me); } finally { if (joined) AttachThreadInput(self, other, false); }
  }
}
"@
$f = New-Object System.Windows.Forms.Form
$f.TopMost = $true; $f.ShowInTaskbar = $false; $f.StartPosition = 'Manual'; $f.Location = New-Object System.Drawing.Point(-32000, -32000); $f.Size = New-Object System.Drawing.Size(1, 1)
$f.Show(); [VpscPickDir]::Raise($f.Handle); $f.Activate()
$p = [VpscPickDir]::Pick($f.Handle, '@TITLE@', '用这个文件夹')
$f.Close()
if ($p) { [Console]::Out.Write($p) }`;
// N2 ④-1 一键装 Claude：官方原生安装（irm https://claude.ai/install.ps1 | iex），不用 Node.js、不用管理员；
// 装到 %USERPROFILE%\.local\bin\claude.exe（node-config.js 会自动找到）。给 Claude 配了代理就走代理。
const INSTALL_PS = `$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
if ($env:LOOP_PROXY) { [System.Net.WebRequest]::DefaultWebProxy = New-Object System.Net.WebProxy($env:LOOP_PROXY) }
irm https://claude.ai/install.ps1 | iex`;
const NET_FAIL = /could not be resolved|无法解析|unable to connect|无法连接|timed out|超时|actively refused|拒绝|SSL|TLS|proxy|代理|403|forbidden|connection was closed|连接已关闭|基础连接/i;
let installing = false;
function installClaude({ run = spawn, os = process.platform, proxy = '', timeoutMs = 15 * 60000 } = {}) {
  if (os !== 'win32') return Promise.reject(Error('一键安装只在 Windows 上：请按官方说明装好 Claude Code 后点「重新检测」'));
  if (installing) return Promise.reject(Error('已经在装了，等它装完'));
  installing = true;
  return new Promise((resolve) => {
    const env = { ...settings.cleanEnv(), ...(proxy && { LOOP_PROXY: proxy, HTTPS_PROXY: proxy, HTTP_PROXY: proxy }) };
    const p = run(PS_EXE, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(INSTALL_PS, 'utf16le').toString('base64')],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env });
    let text = '';
    const keep = (d) => { text = (text + d).slice(-8000); };
    let timedOut = false;
    const t = setTimeout(() => { timedOut = true; p.kill(); }, timeoutMs);
    p.stdout.on('data', keep); p.stderr.on('data', keep);
    const done = (r) => { clearTimeout(t); installing = false; resolve(r); };
    p.once('error', () => done({ ok: false, error: '打不开 PowerShell，没法自动安装', hint: 'npm' }));
    p.once('close', (code) => {
      if (code === 0 && !timedOut) return done({ ok: true });
      const last = text.split(/\r?\n/).map(s => s.trim()).filter(Boolean).pop() || '';
      if (timedOut) return done({ ok: false, error: '装了 15 分钟还没装完，已停下（多半是网络太慢）', hint: 'npm' });
      if (NET_FAIL.test(text)) return done({ ok: false, error: '连不上 Claude 官网（claude.ai）下载安装程序' + (proxy ? '，代理也没走通' : '') + '。国内网络常见：给 Claude 配好代理再试，或者用下面的 npm 方法', hint: 'npm', detail: last.slice(0, 200) });
      return done({ ok: false, error: '官方安装程序没装成功' + (last ? '：' + last.slice(0, 200) : ''), hint: 'npm' });
    });
  });
}
const INSTALLERS = { claude: installClaude };
let picking = false;
// 回环版给新手：不提 git（N2 ⑦ 走查：标题里的「git 仓库的顶层」新手看不懂）；控制台版照旧要仓库顶层
const pickTitle = (edition = require('./edition.js').EDITION) => edition === 'loop' ? '选一个要处理的文件夹' : '选一个项目文件夹（git 仓库的顶层）';
function pickDir(run = spawn, os = process.platform, title = pickTitle()) {
  if (os !== 'win32') return Promise.reject(Error('这台电脑上弹不出选择框，请直接填文件夹路径'));
  if (picking) return Promise.reject(Error('选文件夹的窗口已经开着，先在那边选好或关掉'));
  picking = true;
  return new Promise((resolve, reject) => {
    const script = PICK_PS.replace('@TITLE@', title);
    const p = run(PS_EXE, ['-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const out = [], done = (fn) => { clearTimeout(t); picking = false; fn(); };
    const t = setTimeout(() => p.kill(), 10 * 60000); // 开着不管十分钟就收掉，下次还能再开
    p.stdout.on('data', (d) => out.push(d));
    p.once('error', () => done(() => reject(Error('打不开选文件夹的窗口，请直接填文件夹路径'))));
    p.once('close', (code) => done(() => {
      if (code !== 0) return reject(Error('打不开选文件夹的窗口，请直接填文件夹路径'));
      const dir = Buffer.concat(out).toString('utf8').trim();
      resolve({ path: dir && path.isAbsolute(dir) ? dir : '' }); // 空 = 用户点了取消
    }));
  });
}
// 新项目的编号：取文件夹名里的英文数字（中文名就叫 proj），撞了加 -2、-3
function projectId(root, taken) {
  const base = path.basename(root).replace(/[^\w.-]/g, '').slice(0, 32) || 'proj';
  const first = /^\.+$/.test(base) || base === 'vps' ? 'proj' : base;
  let id = first, n = 2;
  while (taken.has(id)) id = first.slice(0, 29) + '-' + n++;
  return id;
}
const samePath = (a, b) => process.platform === 'win32' ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b);
function controller(dir, getPort, signedPost, direct, { schedule = platform.windows && platform.scheduleLogon, ssh = require('../remote/platform/worker-ssh.js'), transfer = ssh.transfer, wait = require('timers/promises').setTimeout, opencodeTool = {} } = {}) {
  const file = path.join(dir, 'node.json'), secret = path.join(dir, 'node.token');
  const runner = (!direct || direct.loop) && process.platform === 'win32' && require('./win-box/maintenance.js').maintenance(dir, () => settings.read(dir));
  let child, updating = false;
  // 本机登记只在窗口服务启动时走文件系统，不向 HTTP 交付节点令牌。
  function bootstrap(caller, signer) {
    if (!direct || require('./caller-auth.js').readToken(direct.callerDir) !== caller) throw Error('需要本机调用令牌');
    const keys = path.join(dir, 'window-keys'), nodes = path.join(dir, 'nodes');
    for (const folder of [keys, nodes]) {
      platform.privateDir(folder);
      if (!fs.lstatSync(folder).isDirectory()) throw Error('本机登记目录无效');
    }
    const crypto = require('crypto');
    const pub = signer.publicKey.export({ type: 'spki', format: 'der' });
    const key = crypto.createHash('sha256').update(pub).digest('hex');
    function publish(pathname, value) {
      // 已登记过就不再写：Windows 上每次 privateWrite 都要起一次 PowerShell 设 ACL（约 1 秒），EEXIST 也白起
      if (fs.existsSync(pathname)) return;
      try { platform.privateWrite(pathname, value, { exclusive: true }); }
      catch (e) { if (e.code !== 'EEXIST') throw e; }
    }
    const name = 'local-pc', owner = path.join(nodes, name + '.owner'), registered = path.join(nodes, name + '.token');
    publish(path.join(keys, key + '.pub'), pub);
    publish(owner, JSON.stringify(key));
    if (JSON.parse(platform.privateRead(owner)) !== key) throw Error('本机节点属于另一个窗口');
    publish(registered, crypto.randomBytes(32).toString('hex'));
    const token = platform.privateRead(registered);
    if (!/^[a-f0-9]{64}$/.test(token)) throw Error('本机节点令牌无效');
    publish(secret, token);
    if (platform.privateRead(secret) !== token) throw Error('本机节点登记不一致');
    if (!fs.existsSync(file)) settings.save(dir, { ...settings.defaults(), name, enabled: true });
  }
  function stop() {
    if (child?.pid) platform.killTree(child.pid);
  }
  function ensure() {
    if (!fs.existsSync(secret) || child || alive(pidOf(dir)) || !settings.read(dir).enabled) return;
    child = spawn(process.execPath, [path.join(__dirname, 'node-agent.js'), dir, String(getPort())],
      { detached: true, windowsHide: true, stdio: direct ? ['ignore', 'ignore', 'ignore', 'ipc'] : 'ignore', env: { ...settings.cleanEnv(), ...(direct?.loop && { VPSC_EDITION: 'loop' }) } });
    child.once('exit', () => { child = null; });
    child.once('error', () => { child = null; }); child.unref();
  }
  function status() {
    const config = settings.read(dir), st = readJson(path.join(dir, 'node-status.json'), {});
    const pid = pidOf(dir), running = alive(pid);
    const gateway = gatewayState(dir, st, pid, running);
    const { slots, validEffective } = require('../remote/run-slots.js');
    const effective = validEffective(st.effective) ? st.effective :
      { ...slots({ cap: settings.capOf(config), auto: config.autoConcurrency, running: 0, queued: 0 }), memFree: null, cpu: null };
    return { config: settings.publicConfig(config), effective, autoCap: settings.autoCap(), maxRun: settings.MAX_RUN, gateway, ...(direct && { direct: true }), ...(ocOn() && { opencodeDl: ocDl().view() }), ...(direct?.loop && { profileLogin: true }), ...(runner && { isolation: runner.status(config, st.isolation, running ? pid : null) }), platform: process.platform, registered: fs.existsSync(secret), online: config.enabled && Boolean(st.online) && running && Date.now() - st.lastSeen < 90000,
      disk: st.disk, issues: st.issues || [], checks: st.checks || {}, logs: (st.logs || []).slice(-50), running: st.running || [], lastSeen: st.lastSeen || 0,
      today: st.day === new Date().toLocaleDateString() ? st.today : 0 };
  }
  // OpenCode 第一次用到时自动下载（local/opencode-tool.js）：只在本机回环 Windows 上；下好后写 node-check，节点马上重新检测执行者。
  // 执行者路径不用改设置：node-config.js 读的时候，设置里没填就指到下好的这份（用户自己装的优先）
  let ocTool;
  const ocOn = () => Boolean(direct?.loop) && String(opencodeTool.plat || process.platform).startsWith('win32'); // 测试可注入 plat，在 Linux 上也验 Windows 这条路
  const ocDl = () => (ocTool ||= require('./opencode-tool.js').tool(dir, { onReady: () => writeJson(path.join(dir, 'node-check'), Date.now()), ...opencodeTool }));
  const ocMissing = () => { try { return !settings.read(dir).executors?.opencode?.bin; } catch { return false; } };
  // 本机网关（节点子进程）：管理口令只在本进程读，页面拿到的是白名单总览
  let payg;
  function gatewayTarget() {
    const gw = status().gateway;
    return { dir: platform.nodeGatewayDir(dir), port: gw.state === 'running' ? gw.port : 0, state: gw.state };
  }
  async function action(b) {
    if (['revert','revert-round'].includes(b.action)) {
      return signedPost('/flow/window-action', { action: b.action, id: b.id, sha256: b.sha256 });
    }
    if (b.action === 'gateway' || b.action === 'gateway-calibrate') {
      const fg = require('../remote/flow-gateway.js'), t = gatewayTarget();
      if (t.state === 'unconfigured') return { state: 'unconfigured' };
      if (b.action === 'gateway') return fg.overview(t);
      return fg.calibrate(t, b.id, b.values);
    }
    // AI 账号页「按量 API / 自带 Key」：Key 写进本机转发的私有文件，返回值只有尾号（local/payg-keys.js）
    if (typeof b.action === 'string' && b.action.startsWith('payg-key')) {
      payg ||= require('./payg-keys.js').paygKeys(dir);
      const r = await payg.action(b);
      // 存好 Key 而电脑上还没有 OpenCode：这就是「第一次用到」，顺手在后台开始下载（页面上显示进度）
      if (b.action === 'payg-key-save' && ocOn() && ocMissing()) {
        try { return { ...r, opencodeDl: ocDl().start() }; } catch { /* 不支持的系统：卡片上照旧给手动安装 */ }
      }
      return r;
    }
    if (b.action === 'opencode-dl') {
      if (!ocOn()) throw Error('只有本机回环能自动下载 OpenCode');
      if (b.cancel === true) { ocDl().cancel(); await ocDl().idle(); return ocDl().view(); }
      return ocDl().start();
    }
    const cfg = settings.read(dir);
    if (direct && ((b.action === 'remote-add' || !direct.loop && ['runner-setup','runner-undo'].includes(b.action)) ||
        // 回环设置页按项保存（loop-pages.js saveNode）只发改动的字段、不带名字：没带名字时锁内沿用原名，带了别的名字才拒
        b.config && (b.config.name !== undefined && b.config.name !== 'local-pc' || b.config.isolation && b.config.isolation !== 'off' && !(direct.loop && b.config.isolation === 'account')))) throw Error('本机版只提供本机逐单批准节点');
    if (b.action === 'node-weight') {
      const name = b.name ?? cfg.name;
      if (direct && name !== cfg.name) throw Error('请选择本机节点');
      return signedPost('/flow/nodes', { action: b.action, id: name, name, weight: b.weight });
    }
    if (b.action === 'browser-login') {
      if (direct || !ssh.validHost(b.host) || !settings.ids.includes(b.executor)) throw Error('执行机登录参数无效');
      const windowCall = (action, extra) => signedPost('/flow/nodes', { action, name: b.name, id: b.name, ...extra });
      const { id } = await windowCall('login-browser', { executor: b.executor, slot: b.slot || 'default' });
      for (let i = 0; i < 45; i++) {
        const r = await windowCall('login-status');
        if (r.status === 'starting') {
          await ssh.loginTerminal(b.host, id, b.executor);
          return { ok: true };
        }
        if (r.status !== 'waiting') break;
        await wait(1000);
      }
      throw Error('执行机未能准备登录，请检查执行者路径和连接');
    }
    if (b.action === 'update-worker') {
      if (direct || !ssh.validHost(b.host) || !settings.nameOK(b.name)) throw Error('执行机名称或 SSH 主机别名无效');
      const pkg = require('../remote/node-code.js').archive();
      const manage = (action, updateId) => signedPost('/flow/nodes', { action, name: b.name, id: b.name, ...(updateId && { updateId }) });
      const { updateId, version } = await manage('update-begin');
      let transferring = false;
      try {
        if (version !== pkg.version) throw Error('当前窗口的程序与控制面代码版本不一致');
        for (let i = 0; i < 45; i++) {
          if ((await manage('update-status', updateId)).ready) {
            transferring = true;
            await transfer(b.host, { id: updateId, version, sha256: pkg.sha256, data: pkg.bytes.toString('base64') });
            transferring = false;
            return { ok: true };
          }
          await wait(1000);
        }
        throw Error('执行机没有确认空闲，请稍后重试');
      } finally {
        // SSH 中断后远端服务仍会完成回退。预留期结束前不派单。
        if (!transferring) await manage('update-end', updateId);
      }
    }
    if (b.action === 'logon') {
      if (!schedule || typeof b.on !== 'boolean') throw Error('登录时自启需要 Windows 本机节点');
      const edition = require('./edition.js');
      await schedule(b.on, dir, path.join(__dirname, 'node-logon.js'), [edition.EDITION, edition.DATA_DIR, edition.CONTROL_DIR]);
      return { ok: true };
    }
    if (['runner-setup', 'runner-undo'].includes(b.action)) {
      if (!runner) throw Error('需要 Windows 本机节点');
      await runner.start(b.action.slice(7), cfg);
      return status();
    }
    if (b.action === 'approve') {
      if (!cfg.enabled || b.node !== cfg.name) throw Error('只能在干活的那台电脑自己的回环窗口里点允许：到那台电脑上打开回环再点');
      // 只签页面实际展示的字段，不能让控制面给可见提示词搭配另一份指纹。
      const view = proto.startFields(b.start);
      await signedPost('/flow/window-action', { action: 'node-approve', id: view.id, specHash: proto.specHash(view) });
      // N1 ④ 允许开跑只问一次：人在本机窗口勾了「以后不用再问」才记，记在这台电脑的节点设置里（按文件夹）
      if (b.remember === true) trust(view.project, true);
      return { ok: true };
    }
    if (b.action === 'trust') {
      if (typeof b.on !== 'boolean') throw Error('参数无效');
      trust(b.project, b.on);
      return status();
    }
    if (b.action === 'install') {
      const installer = INSTALLERS[b.executor]; // 有官方一键安装的才给装（现在只有 Claude）
      if (!installer) throw Error('只有 Claude 能一键安装');
      const r = await installer({ proxy: cfg.executors?.[b.executor]?.proxy || '' });
      if (!r.ok) return { ...r, installed: false };
      const result = await probe(b.executor, undefined, dir, undefined, direct?.loop);
      return result.installed ? { ok: true, installed: true } : { ok: false, installed: false, error: '安装程序跑完了，但还没检测到 Claude。关掉回环重开一次再点「重新检测」', hint: 'npm' };
    }
    if (b.action === 'check' || b.action === 'login') {
      if (!settings.ids.includes(b.executor)) throw Error('执行者无效');
      const bin = b.bin || cfg.executors[b.executor].bin;
      if (bin && !path.isAbsolute(bin)) throw Error('请输入本机绝对路径');
      if (b.action === 'check') {
        const result = await probe(b.executor, bin, dir, undefined, direct?.loop);
        if (cfg.enabled && bin === cfg.executors[b.executor].bin && !writeJson(path.join(dir, 'node-check'), Date.now())) throw Error('检测状态保存失败');
        return result;
      }
      if (direct?.loop) throw Error('请在 AI 账号页选择账号后登录');
      if (capsOf(b.executor).accounts.homeEnv !== 'CLAUDE_CONFIG_DIR' || !bin || process.platform !== 'win32') throw Error('请在 Windows 本机选择 Claude 程序后登录');
      const env = executorEnv(b.executor, dir);
      fs.mkdirSync(env.CLAUDE_CONFIG_DIR, { recursive: true, mode: 0o700 });
      // 让 Windows 创建有输入输出句柄的新终端。程序路径经环境变量传入。
      await new Promise((resolve, reject) => {
        const launch = "Start-Process -ErrorAction Stop -FilePath (Get-Process -Id $PID).Path -ArgumentList '-NoProfile -NoExit -Command & $env:CLAUDE_NODE_BIN auth login'";
        const p = spawn(PS_EXE, ['-NoProfile', '-NonInteractive', '-Command', launch],
          { windowsHide: true, cwd: dir, stdio: 'ignore', env: { ...env, CLAUDE_NODE_BIN: bin } });
        const fail = () => reject(Error('无法打开 Claude 登录终端'));
        p.once('error', fail); p.once('close', code => code === 0 ? resolve() : fail());
      });
      return { ok: true };
    }
    if (b.action === 'remote-add') {
      // 远程 Linux 执行节点：窗口签名登记，令牌写进本机私有的一次性登记文件，由人拷到执行机导入（local/node-cli.js join）。
      const name = b.name;
      if (typeof name !== 'string' || !/^[a-zA-Z0-9][\w-]{0,39}$/.test(name) || name === 'vps' || name === cfg.name) throw Error('远程节点名无效或与本机节点重名');
      const r = await signedPost('/flow/nodes', { action: 'add', id: name, name });
      if (!/^[a-f0-9]{64}$/.test(r.token)) throw Error('节点登记回复无效');
      const join = path.join(dir, 'node-join');
      fs.mkdirSync(join, { recursive: true, mode: 0o700 });
      const out = path.join(join, name + '.json');
      try { platform.privateWrite(out, JSON.stringify({ v: 1, name, token: r.token })); }
      catch { await signedPost('/flow/nodes', { action: 'remove', id: name, name }); throw Error('无法保存登记文件，已撤销登记'); }
      return { ok: true, name, file: out };
    }
    if (b.action === 'clash-script-generate') {
      return slotProxy.generateClashScript({
        text: typeof b.text === 'string' ? b.text : '',
        lines: Array.isArray(b.lines) ? b.lines : null,
        startPort: b.startPort ?? 7898,
      });
    }
    if (b.action === 'slot-proxy-probe') {
      if (!settings.ids.includes(b.executor)) throw Error('执行者无效');
      const rawSlots = Array.isArray(b.slots) ? b.slots : [b.slot || 'default'];
      const slots = [...new Set(rawSlots.map(s => String(s || 'default')))].slice(0, 20);
      if (!slots.length || slots.some(s => !proto.safeSlot(s))) throw Error('账号名无效');
      const results = {};
      await Promise.all(slots.map(async (slot) => {
        const explicit = settings.hasSlotProxy(cfg, b.executor, slot);
        const addr = explicit || settings.executorProxy(cfg, b.executor, slot);
        if (!addr) {
          results[slot] = { ok: false, unconfigured: true, explicit: false, label: '', error: '未绑定专属出口（当前走系统默认网络）' };
          return;
        }
        const r = await slotProxy.probeExitIp(addr);
        results[slot] = { ...r, explicit: Boolean(explicit) };
      }));
      const duplicates = slotProxy.detectExitIpConflicts(results);
      return { executor: b.executor, results, duplicates, checkedAt: Date.now() };
    }
    if (b.action === 'slot-browser-login') {
      if (!settings.ids.includes(b.executor)) throw Error('执行者无效');
      const slot = String(b.slot || 'default');
      if (!proto.safeSlot(slot)) throw Error('账号名无效');
      const proxyUrl = settings.executorProxy(cfg, b.executor, slot);
      return slotProxy.launchIsolatedBrowser({
        dataDir: dir,
        tool: b.executor,
        slot,
        proxyUrl,
        url: typeof b.url === 'string' ? b.url.trim() : '',
      });
    }
    if (b.action === 'pick-dir') return pickDir();
    if (updating) throw Error('设置正在保存：等一两秒再点一次');
    updating = true;
    try {
      if (b.action === 'disable') {
        // 即使某个项目已被移动，也必须能停用。
        const disabled = settings.update(dir, { enabled: false });
        if (direct) stop();
        else if (fs.existsSync(secret)) {
          await signedPost('/flow/nodes', { action: 'remove', id: disabled.name, name: disabled.name });
          // Windows：刚拉起的节点进程正用 PowerShell 读这份令牌时删会 EBUSY（终审实测 3 次 2 次）；控制面已撤销，等它读完再删
          for (let i = 0; ; i++) {
            try { fs.unlinkSync(secret); break; }
            catch (e) { if (!['EBUSY', 'EPERM'].includes(e.code) || i >= 50) throw e; await new Promise(r => setTimeout(r, 100)); }
          }
        }
      } else if (['enable','save'].includes(b.action)) {
        const next = settings.update(dir, current => {
          const executors = Object.fromEntries(settings.ids.map(id => [id, { ...current.executors[id], ...b.config.executors?.[id] }]));
          if (fs.existsSync(secret) && b.config.name !== undefined && b.config.name !== current.name) throw Error('更名之前请先停用节点');
          // 「允许开跑不再问」只走 trust（本机窗口点允许 / 设置里撤销）；保存设置时按 编号 + 文件夹 原样留着，换了文件夹就不再算
          const projects = Array.isArray(b.config.projects) ? b.config.projects.map(p => {
            const old = current.projects.find(x => x.id === p?.id && x.path === p?.path);
            const { trusted, ...rest } = p || {};
            return old?.trusted ? { ...rest, trusted: true } : rest;
          }) : b.config.projects;
          return { ...b.config, ...(projects && { projects }), executors, enabled: current.enabled };
        }, direct?.loop);
        if (b.action === 'enable') {
          if (!fs.existsSync(secret)) {
            const r = await signedPost('/flow/nodes', { action: 'add', id: next.name, name: next.name });
            if (!/^[a-f0-9]{64}$/.test(r.token)) throw Error('节点登记回复无效');
            try { platform.privateWrite(secret, r.token); }
            catch { await signedPost('/flow/nodes', { action: 'remove', name: next.name }); throw Error('无法保存节点凭据'); }
          }
          settings.update(dir, { enabled: true }, direct?.loop);
        }
        ensure();
      } else if (b.action === 'add-project') {
        // 只追加一项（锁内按最新配置算，不用把整份配置传回来）；路径校验和整份保存时同一套（git 顶层、不碰受保护目录）
        const want = typeof b.path === 'string' ? b.path.trim().replace(/^"(.*)"$/, '$1') : '';
        if (!want || !path.isAbsolute(want)) throw Error('请选一个本机文件夹（要完整路径）');
        const label = typeof b.label === 'string' ? b.label.trim().slice(0, 260) : '';
        let added = '', existed = false;
        settings.update(dir, current => {
          const root = settings.folderRoot(want, dir, undefined, direct?.loop);
          const same = current.projects.find(p => samePath(p.path, root));
          if (same) { added = same.id; existed = true; return {}; }
          added = projectId(root, new Set(current.projects.map(p => p.id)));
          return { projects: [...current.projects, { id: added, label: label || path.basename(root) || added, path: root, verify: [], copyIgnored: [],
            copyUntracked: true, copyDeps: 'auto', executors: settings.ids.slice() }] };
        }, direct?.loop);
        ensure();
        return { ...status(), added, existed };
      } else if (b.action === 'allow-verify') {
        // 批准卡上的「加进允许清单并开跑」：人在本机窗口看过完整命令才点；只往这个项目追加，开跑时节点照样原文比对
        const cmds = Array.isArray(b.cmds) ? b.cmds : [];
        if (!cmds.length || cmds.length > 8 || cmds.some(x => typeof x !== 'string' || !x.trim() || x.length > 8000 || x.includes('\0'))) throw Error('验收命令无效');
        settings.update(dir, current => {
          const p = current.projects.find(x => x.id === b.project);
          if (!p) throw Error('这个文件夹还没加进来：到「设置 → 这台电脑」把它加进来再试');
          const verify = [...p.verify, ...cmds.filter((x, i) => !p.verify.includes(x) && cmds.indexOf(x) === i)];
          return { projects: current.projects.map(x => x === p ? { ...x, verify } : x) };
        }, direct?.loop);
        ensure();
      } else if (b.action === 'slot-proxy-save') {
        if (!settings.ids.includes(b.executor)) throw Error('执行者无效');
        const slot = String(b.slot || 'default');
        if (!proto.safeSlot(slot)) throw Error('账号名无效');
        const proxy = typeof b.proxy === 'string' ? b.proxy.trim() : '';
        if (proxy && !settings.validProxyUrl(proxy)) throw Error('代理地址格式无效（请使用 http://、https:// 或 socks5:// 开头）');
        settings.update(dir, current => {
          const curEx = current.executors[b.executor] || { bin: '' };
          const nextSlots = { ...(curEx.slotProxies || {}) };
          if (proxy) nextSlots[slot] = proxy;
          else delete nextSlots[slot];
          const nextEx = { ...curEx };
          if (Object.keys(nextSlots).length) nextEx.slotProxies = nextSlots;
          else delete nextEx.slotProxies;
          return { executors: { ...current.executors, [b.executor]: nextEx } };
        }, direct?.loop);
        ensure();
        return { ...status(), saved: true, label: proxy ? slotProxy.proxyLabel(proxy) : '' };
      } else if (b.action === 'slot-proxy-save-batch') {
        if (!settings.ids.includes(b.executor)) throw Error('执行者无效');
        const incoming = b.slotProxies;
        if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) throw Error('批量代理配置格式无效');
        const entries = Object.entries(incoming);
        if (!entries.length || entries.length > 32) throw Error('请提供 1–32 条账号代理映射');
        for (const [slot, url] of entries) {
          if (!proto.safeSlot(slot)) throw Error('账号名无效：' + slot);
          const trimmed = typeof url === 'string' ? url.trim() : '';
          if (trimmed && !settings.validProxyUrl(trimmed)) throw Error('代理地址格式无效：' + slot);
        }
        const defaultProxy = typeof b.defaultProxy === 'string' ? b.defaultProxy.trim() : undefined;
        if (defaultProxy && !settings.validProxyUrl(defaultProxy)) throw Error('默认代理地址格式无效');
        settings.update(dir, current => {
          const curEx = current.executors[b.executor] || { bin: '' };
          const nextSlots = { ...(curEx.slotProxies || {}) };
          for (const [slot, url] of entries) {
            const trimmed = typeof url === 'string' ? url.trim() : '';
            if (trimmed) nextSlots[slot] = trimmed;
            else delete nextSlots[slot];
          }
          const nextEx = { ...curEx };
          if (defaultProxy !== undefined) {
            if (defaultProxy) nextEx.proxy = defaultProxy;
            else delete nextEx.proxy;
          }
          if (Object.keys(nextSlots).length) nextEx.slotProxies = nextSlots;
          else delete nextEx.slotProxies;
          return { executors: { ...current.executors, [b.executor]: nextEx } };
        }, direct?.loop);
        ensure();
        return status();
      } else throw Error('未知节点操作');
      return status();
    } finally { updating = false; }
  }
  function trust(id, on) {
    settings.update(dir, current => {
      const p = current.projects.find(x => x.id === id);
      if (!p) throw Error('项目未登记');
      const top = p.parent ? current.projects.find(x => x.id === p.parent) : p;
      return { projects: current.projects.map(x => x === top ? { ...x, trusted: on } : x) };
    }, direct?.loop);
    ensure();
  }
  return { status, action, ensure, stop, bootstrap };
}
module.exports = { controller, gatewayState, pickDir, pickTitle, installClaude };
