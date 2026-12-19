'use strict';
// Linux 执行节点的沙箱：每单一次性 bubblewrap（共用 remote/sandbox.js 的命令）。
// 当单副本挂到 /work、当单临时家目录挂到 /home/worker；执行者只能经本单 CONNECT 代理出网（只放行公网），
// 验收命令断网、也看不到当单登录文件。节点本身的状态目录、源码和本人家目录都不挂进去。
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { inside } = require('../remote/platform/paths.js');
const { DEP_CACHES, cleanEnv, workerHome, boxCommand, outboundProxy } = require('../remote/sandbox.js');

const WORK = '/work';
const BWRAP = '/usr/bin/bwrap';
const RELAY = path.join(__dirname, '..', 'remote', 'flow-relay.js');
// 节点用的 Node 安装目录（装机脚本是 /opt/node22），整份只读挂进去：验收的 npm 和 npm 装的执行者都在里面。
const RUNTIME = path.dirname(path.dirname(process.execPath));
const SYSTEM = ['/usr', '/bin', '/sbin', '/lib', '/lib64'];
const AGY_TOKEN = '.gemini/antigravity-cli/antigravity-oauth-token';

function supported(hostPlatform = process.platform) {
  return hostPlatform === 'linux' && fs.existsSync(BWRAP);
}

// 跟工作流一样先空跑一次 /bin/true：执行者（有网）和验收（断网）两种配置都要能起来。
async function probe(run = execFile) {
  if (!supported()) return { ok: false, reason: '没有 bubblewrap（/usr/bin/bwrap）' };
  try {
    for (const net of ['executor', 'private']) {
      const [cmd, args] = boxCommand(net, [], '/', '/bin/true', []);
      await new Promise((resolve, reject) => run(cmd, args, { cwd: '/', env: cleanEnv, timeout: 5000 },
        e => e ? reject(e) : resolve()));
    }
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: String(e.stderr || e.message || e).trim().slice(-240) };
  }
}

// 主机上的副本 / 家目录路径换成沙箱里的路径；不在两者之内的一律拒绝，不让主机路径漏进沙箱。
function innerPath(job, p) {
  for (const [host, box] of [[job.work, WORK], [job.home, workerHome]]) {
    if (p === host) return box;
    if (inside(p, host)) return path.posix.join(box, path.relative(host, p).split(path.sep).join('/'));
  }
  throw Error('路径超出当单目录');
}
function innerValue(job, v) {
  return typeof v === 'string' && path.isAbsolute(v) && (inside(v, job.work) || inside(v, job.home)) ? innerPath(job, v) : v;
}

// 执行者装在系统目录或节点的 Node 目录里就不用另挂；别处（如官方安装脚本放在家目录）只读挂它所在的那一层目录。
// 那一层不能是家目录、节点状态目录或它们的上级，也不能落在登录 / 钥匙目录里。
const PRIVATE = ['.ssh', '.gnupg', '.config', '.gemini', '.grok', '.cursor', '.local/share/opencode'];
function programMounts(bin, state, home = os.homedir()) {
  const real = fs.realpathSync(bin);
  if ([...SYSTEM, RUNTIME].some(d => inside(real, d))) return { command: real, mounts: [] };
  const dir = path.dirname(real);
  const top = inside(dir, home) && dir !== home ? path.relative(home, dir).split(path.sep)[0] : '';
  if ([home, state].some(p => inside(p, dir)) || inside(dir, state) || /^\.(codex|claude)/.test(top) ||
      PRIVATE.some(p => inside(dir, path.join(home, p)))) throw Error('执行者程序位置不安全：' + real);
  return { command: real, mounts: ['--ro-bind', dir, dir] };
}

// OpenCode 启动时要在 ~/.config/opencode 里装插件依赖（约 60 MB）；当单家目录是空的，经代理现装会占满 CPU 卡住（#83）。
// 把节点账户已装好的依赖只读挂进去；没装过或是链接就照旧现装。只挂依赖，不挂整个目录。
function opencodeDeps(owner = os.homedir()) {
  const dir = path.join(fs.realpathSync(owner), '.config', 'opencode');
  const plain = (name, kind) => {
    try { const p = path.join(dir, name); return fs.realpathSync(p) === p && fs.lstatSync(p)[kind](); } catch { return false; }
  };
  if (!plain('node_modules', 'isDirectory')) return [];
  return ['node_modules', ...['package.json', 'package-lock.json'].filter(name => plain(name, 'isFile'))]
    .flatMap(name => ['--ro-bind', path.join(dir, name), path.posix.join(workerHome, '.config/opencode', name)]);
}

async function prepare({ state, executor, jobDir, work, home, read, sensitive, vars, resourceLimits, roDeps = [], binds = [] }) {
  // getpwuid 查到的也应是沙箱里的 worker，不能借主机 passwd 找到节点账户的真实家目录。
  const uid = process.getuid(), gid = process.getgid();
  await fsp.writeFile(path.join(jobDir, 'passwd'), `worker:x:${uid}:${gid}::${workerHome}:/bin/sh\n`, { mode: 0o600 }); // guard:ok 本单沙箱的临时 passwd
  await fsp.writeFile(path.join(jobDir, 'group'), `worker:x:${gid}:\n`, { mode: 0o600 }); // guard:ok 本单沙箱的临时 group
  const job = { kind: 'bwrap', state, executor, jobDir, work, home, read, sensitive, vars, roDeps, resourceLimits, binds };
  job.inner = p => innerPath(job, p);
  return job;
}

// 返回 [程序, 参数, 收尾]。verify 为真时是验收：断网、不挂当单家目录。
async function command(job, bin, args, { cwd, verify = false } = {}) {
  const base = ['--ro-bind', path.join(job.jobDir, 'passwd'), '/etc/passwd', '--ro-bind', path.join(job.jobDir, 'group'), '/etc/group'];
  if (RUNTIME !== '/usr') base.push('--ro-bind', RUNTIME, RUNTIME);
  base.push('--setenv', 'PATH', path.join(RUNTIME, 'bin') + ':' + cleanEnv.PATH);
  // 当单家目录在 tmpfs 家目录之上，副本放 /work；只读单的副本只读挂。
  if (!verify) base.push('--bind', job.home, workerHome, ...(job.executor === 'opencode' ? opencodeDeps() : []));
  base.push(job.read && !verify ? '--ro-bind' : '--bind', job.work, WORK);
  if (!verify && job.codeMounts) base.push(...job.codeMounts);
  // 混合存底（视频文件夹）：原文件夹只读挂在原路径，这一单的输出文件夹可写（挂在它后面盖住只读）；验收不挂
  if (!verify) for (const b of job.binds || []) if (b && path.isAbsolute(b.src) && fs.existsSync(b.src)) base.push(b.ro ? '--ro-bind' : '--bind', b.src, b.src);
  // 只读依赖（node_modules / .venv / venv）按 VPS 同口径只读挂载，并给 node_modules 缓存目录挂临时盘。
  for (const name of job.roDeps || []) {
    const dir = path.join(job.work, name);
    if (!fs.existsSync(dir)) continue;
    const real = fs.realpathSync(dir);
    if (!inside(real, job.work) || !fs.statSync(real).isDirectory()) continue;
    const dest = innerPath(job, real);
    base.push('--ro-bind', real, dest);
    if (name !== 'node_modules') continue;
    for (const c of DEP_CACHES) {
      const p = path.join(real, c);
      try { fs.mkdirSync(p); } catch (e) { if (e.code !== 'EEXIST') throw e; }
      if (fs.lstatSync(p).isDirectory()) base.push('--tmpfs', path.posix.join(dest, c));
    }
  }
  // 只给当单准备的变量（当单登录目录、Git safe.directory 等），主机路径换成沙箱路径；
  // 节点进程自己的环境（XDG_*、systemd 变量等）不带进去，免得执行者按主机路径找登录文件。
  const extra = verify ? {} : { ...job.vars };
  for (const k of ['PATH', 'HOME', 'USERPROFILE', 'USER', 'LOGNAME', 'LANG']) delete extra[k];
  for (const [k, v] of Object.entries(extra)) if (/^[A-Z_][A-Z0-9_]*$/i.test(k) && typeof v === 'string') base.push('--setenv', k, innerValue(job, v));
  const program = programMounts(bin, job.state);
  base.push(...program.mounts);
  // npm 装的执行者以 node + JS 入口启动：入口在 Node 目录外时同样只读挂它那一层。
  if (program.command === fs.realpathSync(process.execPath) && /^\/.*\.[cm]?js$/.test(args[0] || '')) {
    const entry = programMounts(args[0], job.state);
    base.push(...entry.mounts);
    args = [entry.command, ...args.slice(1)];
  }
  const inner = innerPath(job, cwd);
  if (verify) {
    const [cmd, a] = boxCommand('private', base, inner, program.command, args);
    return [cmd, a, async () => {}];
  }
  // 沙箱断网，出网只走本单代理：短路径放套接字，避免超过 108 字节上限。
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'vpsc-'));
  const socket = path.join(tmp, 'e.sock');
  const proxy = outboundProxy();
  try { await proxy.listen(socket); }
  catch (e) { await fsp.rm(tmp, { recursive: true, force: true }); throw e; }
  if (job.gatewaySocket) base.push('--ro-bind', job.gatewaySocket, '/run/vpsc-gateway.sock');
  base.push('--ro-bind', socket, '/run/vpsc-egress.sock', '--ro-bind', RELAY, '/run/vpsc-relay.js');
  const [cmd, a] = boxCommand('executor', base, inner, process.execPath, ['/run/vpsc-relay.js', program.command, ...args], job.executor);
  return [cmd, a, async () => { await proxy.close(); await fsp.rm(tmp, { recursive: true, force: true }); }];
}

// 执行者写回的登录文件：沙箱里的进程此时都已结束，只拒绝链接（含上级目录换成链接）、非普通文件和超大文件。
function readBack(home, file) {
  const base = fs.realpathSync(home);
  const target = path.join(base, path.relative(home, file));
  if (!inside(target, base) || fs.realpathSync(target) !== target) throw Error('临时登录文件被换成链接');
  const fd = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > 1 << 20) throw Error('临时登录文件无效');
    return fs.readFileSync(fd);
  } finally { fs.closeSync(fd); }
}

// 交给 win-box/job-home.js 的 prepare：Linux 没有新账户凭据库，反重力的令牌就是本人家目录里的文件。
function loginOptions(home, owner = os.homedir()) {
  const token = path.join(owner, AGY_TOKEN);
  const { privateWrite } = require('../remote/platform/index.js');
  return {
    owner,
    read: async file => readBack(home, file),
    credential: (op, input) => op === 'read' ? fs.readFileSync(token) : privateWrite(token, input.toString('utf8')),
    clear: async () => {},
  };
}

module.exports = { WORK, RUNTIME, supported, probe, prepare, command, innerPath, programMounts, opencodeDeps, readBack, loginOptions };

// Code 是交互式长进程。异步准备好本轮代理和固定的程序前缀后，驱动的同步探测、
// ACP 和 app-server 也必须经过同一层 bwrap；只允许在程序名之后追加参数。
async function codeTurn({ state, owner, spec, work, refs, imgDir, bin, resourceLimits, spawn, execFileSync }) {
  const { executor, slot = 'default' } = spec;
  const { protocol } = require('../remote/code-driver.js').DRIVERS[executor];
  const { limitCommand } = require('../remote/platform/linux.js');
  const child = require('node:child_process');
  const jobDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'vpsc-code-'));
  const home = path.join(jobDir, 'home');
  let login, closeProxy;
  async function close() {
    try { await closeProxy?.(); }
    finally {
      try { await login?.finish(); }
      finally { await fsp.rm(jobDir, { recursive: true, force: true }); }
    }
  }
  try {
    await fsp.mkdir(home, { mode: 0o700 });
    // 每轮只复制所选号的登录文件，不沿用执行者写过的家目录或设置。
    const profile = require('../remote/executor-caps.js').capsOf(executor).accounts.homeEnv === 'profile-dir'
      ? require('../remote/node-proto.js').accountHome(owner, executor, slot || 'default') : owner;
    if (profile !== owner && fs.realpathSync(profile) !== profile) throw Error('反重力账号目录不能是链接');
    login = require('./win-box/job-home.js').prepare(state, { executor, accountSlot: slot || 'default' },
      home, loginOptions(home, profile));
    await login.start();
    const job = await prepare({ state, executor, jobDir, work, home, read: spec.permMode === 'plan', vars: login.vars, resourceLimits });
    const mounts = job.codeMounts = [];
    const git = path.join(work, '.git'), stat = fs.lstatSync(git, { throwIfNoEntry: false });
    if (stat) {
      if (!stat.isDirectory() && !stat.isFile()) throw Error('Git 元数据不能是链接');
      mounts.push('--ro-bind', git, WORK + '/.git');
    }
    const refDirs = refs.map((src, i) => {
      const dest = '/run/vpsc-refs/' + i;
      mounts.push('--ro-bind', src, dest);
      return dest;
    });
    const imageDir = protocol === 'codex-app-server' && imgDir && '/run/vpsc-images';
    if (imageDir) mounts.push('--ro-bind', imgDir, imageDir);
    // 只跨轮保留同一项目、会话、执行者和账号的对话数据，宿主不解析沙箱留下的内容。
    const history = path.join(state, 'code-box-sessions');
    const key = require('node:crypto').createHash('sha256').update(JSON.stringify([work, spec.sessionId, executor, slot])).digest('hex');
    const parts = {
      'codex-app-server': ['codex/sessions'],
      'claude-stream': ['claude/projects'],
      acp: ['.gemini/antigravity-cli/brain', '.gemini/antigravity-cli/conversations'],
    }[protocol];
    for (const [i, part] of parts.entries()) {
      const source = path.join(history, key + '-' + i);
      for (const p of [history, source]) {
        try { await fsp.mkdir(p, { mode: 0o700 }); } catch (e) { if (e.code !== 'EEXIST') throw e; }
        if (!(await fsp.lstat(p)).isDirectory()) throw Error('Code 历史目录不能是链接');
      }
      mounts.push('--bind', source, path.posix.join(workerHome, part));
    }
    const [cmd, prefix, cleanup] = await module.exports.command(job, bin.cmd, bin.args, { cwd: work });
    closeProxy = cleanup;
    const permSocket = protocol === 'claude-stream' ? path.join(jobDir, 'perm.sock') : '';
    const permFile = path.join(jobDir, 'perm.json');
    let permReady = false;
    function wrap(run) {
      return (exe, args, opts = {}) => {
        if (exe !== bin.cmd || bin.args.some((v, i) => args[i] !== v)) throw Error('Code 执行程序不匹配');
        const flags = prefix.slice();
        // 探测从临时盘启动，不能在拍轮前快照之前写项目。
        if (opts.cwd !== WORK) {
          const mount = flags.findIndex((v, i) => v === work && flags[i + 1] === WORK && ['--bind', '--ro-bind'].includes(flags[i - 1]));
          if (mount < 1 || !flags.includes('--chdir')) throw Error('Code 沙箱缺少工作区');
          flags[flags.indexOf('--chdir') + 1] = '/tmp';
          flags[mount - 1] = '--ro-bind';
        }
        const env = opts.env || {};
        if (permSocket && env.VPSC_CODE_PERM_TOKEN) {
          // 每轮独享，只把回调地址和临时令牌交给本轮 MCP；不带入命令行及宿主环境。
          if (!permReady) {
            if (!require('../remote/jsonfile.js').writeJson(permFile, { callbackUrl: env.VPSC_CODE_PERM_URL,
              token: env.VPSC_CODE_PERM_TOKEN, sessionId: spec.sessionId, turnN: spec.turnN })) throw Error('无法准备本轮批准桥');
            permReady = true;
          }
          flags.splice(flags.indexOf('--remount-ro'), 0, '--ro-bind', permSocket, '/run/vpsc-code-perm.sock',
            '--ro-bind', permFile, '/run/vpsc-code-perm.json',
            '--ro-bind', path.join(__dirname, '..', 'remote', 'code-perm-mcp.js'), '/run/vpsc-code-perm.js');
        }
        const [program, argv] = limitCommand(cmd, [...flags, ...args.slice(bin.args.length)], resourceLimits);
        return run(program, argv, { ...opts, cwd: '/', env: cleanEnv, shell: false });
      };
    }
    return { close, refDirs, imageDir, sensitive: login.sensitive, driverOptions: {
      HOME: workerHome, permSocket, getBins: () => ({ [executor]: bin }), baseEnv: () => ({}),
      spawn: wrap(spawn || child.spawn), execFileSync: wrap(execFileSync || child.execFileSync),
    } };
  } catch (e) { await close(); throw e; }
}
module.exports.codeTurn = codeTurn;

// 用一次性空家目录、只读工作区和公网代理做目录上架检查。HTTP 也走同一沙箱。
async function catalogCheck(state, spec, signal) {
  const tools = require('../remote/tools.js');
  const parsed = tools.validateCatalogProbe({ spec });
  const http = parsed.transport === 'http';
  const bin=http?'/usr/bin/curl':[path.join(RUNTIME,'bin',parsed.runner),'/usr/bin/'+parsed.runner,'/usr/local/bin/'+parsed.runner].find(f=>fs.existsSync(f));
  if (!bin) throw Error('执行机缺少插件启动程序');
  const tmp=await fsp.mkdtemp(path.join(os.tmpdir(),'catalog-probe-'));
  const home=path.join(tmp,'home'),work=path.join(tmp,'work');
  const limit = require('../remote/platform/linux.js').limitCommand;
  try {
    await fsp.mkdir(home);await fsp.mkdir(work);
    // 虚拟内存上限下 WebAssembly 默认要给每块内存预留约 10 GB 地址空间，分不到；--disable-wasm-trap-handler 改成显式越界检查就不用预留。
    // 不能用 --jitless：它把 WebAssembly 整个关掉，Node 自带的 fetch（undici 的 HTTP 解析是 wasm）一用就崩，多数 MCP 服务起不来。
    // 在 Linux 执行机（Node 22.23）上实测过：只限堆 → wasm 分不到内存；jitless → WebAssembly 未定义；这一组 → fetch 正常。
    const job=await prepare({state,jobDir:tmp,home,work,read:true,vars:{NODE_OPTIONS:'--max-old-space-size=192 --disable-wasm-trap-handler'}});
    if (http) {
      async function fetchFn(url,opts) {
        const headers=Object.entries(opts.headers).flatMap(([k,v])=>['--header',k+': '+v]);
        const args=['--silent','--show-error','--noproxy','','--proto','=https','--max-time','8','--max-filesize','524288',
          '--suppress-connect-headers','--include',...headers,'--data-binary',opts.body,'--',url];
        const [cmd,argv,close]=await command(job,bin,args,{cwd:work});
        const [exe,flags]=limit(cmd,argv,{memoryMiB:1536,cpuSeconds:12,processes:128});
        try {
          const {stdout}=await require('node:util').promisify(execFile)(exe,flags,{timeout:9000,signal:opts.signal,maxBuffer:600000});
          const split=stdout.indexOf('\r\n\r\n');
          const lines=stdout.slice(0,split).split('\r\n'),status=Number(lines.shift().split(' ')[1]);
          const responseHeaders=new Headers();
          for (const line of lines) {
            const i=line.indexOf(':');
            if (i>0) responseHeaders.set(line.slice(0,i),line.slice(i+1).trim());
          }
          return new Response(stdout.slice(split+4),{status,headers:responseHeaders});
        } finally {await close();}
      }
      return await tools.checkServer(spec,{signal,timeoutMs:15000,fetchFn});
    }
    const [cmd,argv,close]=await command(job,bin,parsed.args,{cwd:work});
    const [exe,flags]=limit(cmd,argv,{memoryMiB:1536,cpuSeconds:18,processes:128});
    try { return await tools.checkServer({...spec,command:exe,args:flags},{signal,timeoutMs:20000}); }
    finally {await close();}
  } finally {await fsp.rm(tmp,{recursive:true,force:true});}
}
module.exports.catalogCheck=catalogCheck;
