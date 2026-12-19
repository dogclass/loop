'use strict';
// 每个请求一个隔离进程。只把验过的字节写进私有临时目录，不再按插件安装路径打开入口。
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const net = require('node:net');
const childProcess = require('node:child_process');
const { boxCommand, cleanEnv, publicTarget } = require('./sandbox.js');
const platform = require('./platform/index.js');
const { filePath } = require('./plugin-manifest.js');
const IO_MAX = 2 << 20, NET_MAX = 32 << 20;
const STAGE_MAX_BYTES = 200 * 1024 * 1024;
const STAGE_MAX_FILES = 20000;
const STALE_STAGE_MS = 60 * 60 * 1000;
const TIMEOUT = '插件运行超时，已结束子进程';
const cleanedStageDirs = new Set();

function abortError() {
  return Object.assign(Error('插件运行已取消'), { code: 'ABORT_ERR' });
}

// 先按 lstat 遍历统计（绝不跟随软链），超过大小或文件数上限即拒绝；复制时逐项响应 signal.aborted。
async function stageWorkdir(cwd, dest, { maxBytes = STAGE_MAX_BYTES, maxFiles = STAGE_MAX_FILES, signal } = {}) {
  const entries = [];
  let totalBytes = 0;
  let totalFiles = 0;
  async function scan(curDir, relDir) {
    if (signal?.aborted) throw abortError();
    const names = await fsp.readdir(curDir);
    for (const name of names) {
      if (signal?.aborted) throw abortError();
      const src = path.join(curDir, name);
      const rel = relDir ? path.join(relDir, name) : name;
      let st;
      try { st = await fsp.lstat(src); } catch { continue; }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        entries.push({ kind: 'dir', rel, src });
        await scan(src, rel);
      } else if (st.isFile() && st.nlink === 1) {
        totalFiles++;
        if (totalFiles > maxFiles) throw Error(`工作副本文件数超过插件沙箱上限（${maxFiles}）`);
        totalBytes += st.size;
        if (totalBytes > maxBytes) throw Error(`工作副本大小超过插件沙箱上限（${Math.max(1, Math.round(maxBytes / (1024 * 1024)))} MB）`);
        entries.push({ kind: 'file', rel, src });
      }
    }
  }
  await scan(cwd, '');
  if (signal?.aborted) throw abortError();
  await fsp.mkdir(dest, { recursive: true });
  let copiedBytes = 0;
  for (const item of entries) {
    if (signal?.aborted) throw abortError();
    const target = path.join(dest, item.rel);
    if (item.kind === 'dir') {
      await fsp.mkdir(target, { recursive: true });
    } else {
      let st;
      try { st = await fsp.lstat(item.src); } catch { continue; }
      if (!st.isFile() || st.nlink !== 1) continue;
      copiedBytes += st.size;
      if (copiedBytes > maxBytes) throw Error(`工作副本大小超过插件沙箱上限（${Math.max(1, Math.round(maxBytes / (1024 * 1024)))} MB）`);
      await fsp.copyFile(item.src, target);
      if (signal?.aborted) throw abortError();
    }
  }
  return { files: totalFiles, bytes: copiedBytes };
}

async function cleanStaleStages(dataDir, { now = Date.now, staleMs = STALE_STAGE_MS } = {}) {
  if (!dataDir) return 0;
  let names;
  try { names = await fsp.readdir(dataDir); } catch { return 0; }
  let removed = 0;
  const cutoff = now() - staleMs;
  for (const name of names) {
    if (!name.startsWith('.plugin-')) continue;
    const full = path.join(dataDir, name);
    try {
      const st = await fsp.lstat(full);
      if (!st.isDirectory() || st.mtimeMs >= cutoff) continue;
      await fsp.rm(full, { recursive: true, force: true, maxRetries: 3 });
      removed++;
    } catch { /* 清理单个残留目录失败不影响其他目录 */ }
  }
  return removed;
}

// 密钥单独传入，只接受清单指名的字符串。请求正文里的同名字段不能绕过过滤。
function requestFor(m, input, secrets = {}) {
  if (m.type === 'verifier' && (!Array.isArray(input?.files) || typeof input.job?.id !== 'string'))
    throw Error('验证器需要任务编号和文件列表');
  const request = m.type === 'verifier' ? { cwd: input.cwd, files: input.files, base: input.base ?? null,
    job: { id: input.job.id, lock: input.job.lock ?? [], verify: input.job.verify ?? '' } } : { ...input };
  if (m.permissions.fs === 'none') request.cwd = '';
  delete request.secrets;
  if (m.permissions.secrets.length) request.secrets = Object.fromEntries(m.permissions.secrets
    .filter(k => Object.hasOwn(secrets, k) && typeof secrets[k] === 'string').map(k => [k, secrets[k]]));
  return request;
}

function allowedTarget(allowed, target, resolve = publicTarget) {
  if (typeof target !== 'string' || !allowed.some(item => item.toLowerCase() === target.toLowerCase())) throw Error('目标不在插件网络权限里');
  // 复用执行者代理的公网检查，解析一次，只拨这一次核对过的数字 IP。
  return resolve(target);
}

// 只有控制面能拨号。匿名管道仅属于当前请求，收到结束、拒绝或超时就关掉所有连接。
function connections(allowed, child, stop) {
  const peers = new Map();
  let done = false, buffer = '', total = 0;
  function send(frame) {
    if (done || child.stdin.destroyed) return;
    child.stdin.write(JSON.stringify(frame) + '\n');
  }
  function close() {
    done = true;
    for (const socket of peers.values()) socket?.destroy();
    peers.clear();
  }
  async function connect(id, authority) {
    let target;
    try { target = await allowedTarget(allowed, authority); }
    catch { peers.delete(id); send(['denied', id]); return; }
    if (done || !peers.has(id)) return;
    const s = net.connect(target);
    peers.set(id, s);
    s.on('connect', () => send(['ready', id]));
    s.on('data', data => {
      total += data.length;
      if (total > NET_MAX) return stop('插件网络流量过大');
      send(['data', id, data.toString('base64')]);
    });
    s.on('error', () => s.destroy());
    s.on('close', error => { if (peers.delete(id)) send([error ? 'error' : 'end', id]); });
  }
  function onFrame([op, id, data]) {
    if (op === 'done') { close(); child.stdin.end(); return; }
    if (!Number.isSafeInteger(id) || id < 1) throw Error();
    if (op === 'connect') {
      if (peers.size >= 16 || peers.has(id)) throw Error();
      peers.set(id, null);
      connect(id, data).catch(() => stop('插件网络连接失败'));
      return;
    }
    const s = peers.get(id);
    if (!s) return;
    if (op === 'data' && typeof data === 'string') s.write(Buffer.from(data, 'base64'));
    else if (op === 'end') s.end();
    else if (op === 'close') s.destroy();
    else throw Error();
  }
  child.stderr.on('data', chunk => {
    if (done) return;
    total += chunk.length;
    if (total > NET_MAX) return stop('插件网络流量过大');
    buffer += chunk.toString('utf8');
    let i;
    try {
      while ((i = buffer.indexOf('\n')) >= 0) {
        onFrame(JSON.parse(buffer.slice(0, i)));
        buffer = buffer.slice(i + 1);
      }
      if (buffer.length > 65536) throw Error();
    } catch { stop('插件网络通道异常'); }
  });
  return close;
}

function invoke({ cmd, args, env, cwd, account }, input, allowed, timeoutMs, signal) {
  signal?.throwIfAborted();
  const line = JSON.stringify(input) + '\n';
  if (Buffer.byteLength(line) > IO_MAX) throw Error('插件输入太大');
  return new Promise((resolve, reject) => {
    const child = childProcess.spawn(cmd, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, detached: platform.processGroup });
    let error, inputFailed = false, size = 0;
    const output = [];
    const endNet = allowed.length ? connections(allowed, child, stop) : () => {};
    if (!allowed.length) child.stderr.resume();
    function terminate() {
      endNet();
      if (child.pid && child.exitCode === null) {
        try { platform.killTree(child.pid); } catch { child.kill('SIGKILL'); }
      }
    }
    function stop(why) {
      if (error) return;
      error = Error(why);
      terminate();
    }
    // Windows 助手自己按时结束入口，给它留出创建、清理 AppContainer 的时间。卡住仍杀整棵树。
    const hardLimit = account ? Math.min(2147483647, timeoutMs + 5000) : timeoutMs;
    const timer = setTimeout(() => stop(TIMEOUT), hardLimit);
    const cancel = () => stop('插件运行已取消');
    signal?.addEventListener('abort', cancel, { once: true });
    child.once('error', () => stop('插件沙箱启动失败'));
    // 沙箱或入口提前退出时，EPIPE 可能先于 close。保留退出原因，写入不完整也不能采信响应。
    child.stdin.on('error', () => {
      if (error || inputFailed) return;
      inputFailed = true;
      terminate();
    });
    child.stdout.on('data', bytes => {
      size += bytes.length;
      if (size > IO_MAX) stop('插件输出太大');
      else output.push(bytes);
    });
    child.once('close', code => {
      signal?.removeEventListener('abort', cancel);
      clearTimeout(timer);
      endNet();
      if (!error && account && code === 124) return reject(Error(TIMEOUT));
      if (error || code !== 0) return reject(error || Error('插件沙箱或入口运行失败'));
      if (inputFailed || !child.stdin.writableFinished) return reject(Error('插件输入失败'));
      try { resolve(JSON.parse(Buffer.concat(output).toString('utf8'))); }
      catch { reject(Error('插件输出不是单个 JSON')); }
    });
    if (allowed.length) child.stdin.write(line);
    else child.stdin.end(line);
  });
}

function nodeArgs(root, network, work, platformName = process.platform, flags = process.allowedNodeEnvironmentFlags) {
  const args = ['--max-old-space-size=128'];
  if (flags.has('--allow-fs-read') && (!network || flags.has('--allow-worker'))) {
    args.push('--no-warnings', flags.has('--permission') ? '--permission' : '--experimental-permission', '--allow-fs-read=' + root);
    if (work) args.push('--allow-fs-read=' + work);
    if (network) args.push('--allow-worker');
  } else if (platformName === 'win32') throw Error('插件沙箱需要支持文件权限的 Node');
  return args;
}

async function linuxMode() {
  // 两种模式都断网。只用 /bin/true 探测，避免隔离启动失败时输入管道先报错，掩盖真正的原因。
  // 绝不拿插件入口做探测或重试。两种模式都失败时，不启动入口也不发送请求。
  for (const mode of ['outer', 'private']) {
    const [cmd, args] = boxCommand(mode, [], '/', '/bin/true', []);
    const ok = await new Promise(resolve => childProcess.execFile(cmd, args,
      { cwd: '/', windowsHide: true, env: cleanEnv, timeout: 5000 }, err => resolve(!err)));
    if (ok) return mode;
  }
  throw Error('插件沙箱不可用，请检查 bwrap 和命名空间权限');
}

async function command(stage, dataDir, m, cwd, timeoutMs, {
  platformName = process.platform,
  maxBytes = STAGE_MAX_BYTES,
  maxFiles = STAGE_MAX_FILES,
  signal,
  linuxModeImpl = linuxMode,
  winBox = null,
  nodeFlags = process.allowedNodeEnvironmentFlags,
} = {}) {
  const network = m.permissions.net.length > 0;
  if (platformName === 'linux') {
    const mode = await linuxModeImpl();
    const args = nodeArgs('/plugin', network, cwd && '/work', platformName, nodeFlags);
    const mounts = ['--ro-bind', process.execPath, '/node', '--ro-bind', stage, '/plugin'];
    if (cwd) mounts.push('--ro-bind', cwd, '/work');
    if (!network) args.push('--require');
    args.push('/plugin/channel.cjs');
    args.push('/plugin/code/' + m.entry);
    const [cmd, argv] = boxCommand(mode, mounts, '/plugin/code', '/node', args);
    return { cmd, args: argv, env: cleanEnv, cwd: '/', work: cwd ? '/work' : '' };
  }
  if (platformName !== 'win32') throw Error('当前平台没有插件沙箱');
  const account = winBox?.account || require('../local/win-box/account.js');
  if (account.changing(dataDir) !== 'ready') throw Error('请先设置 Windows 低权限账户并通过隔离体检');
  const cfg = winBox?.readConfig ? winBox.readConfig(dataDir) : require('../local/node-config.js').read(dataDir);
  const box = winBox?.maintenance ? winBox.maintenance(dataDir, () => cfg) : require('../local/win-box/maintenance.js').maintenance(dataDir, () => cfg);
  const { readJson } = require('./jsonfile.js');
  const state = readJson(path.join(dataDir, 'node-status.json'), {});
  const pid = readJson(path.join(dataDir, 'node.lock'), {})?.pid;
  const status = box.status(cfg, state?.isolation, pid);
  if (status.phase !== 'ready' || !account.passed(cfg, status.health)) throw Error('请先设置 Windows 低权限账户并通过隔离体检');
  await account.compile(dataDir);
  const exe = path.join(stage, 'node.exe'), work = cwd ? path.join(stage, 'work') : '';
  if (signal?.aborted) throw abortError();
  await fsp.copyFile(process.execPath, exe);
  // 只给副本授权，绝不修改原项目 ACL；按大小/文件数上限与取消信号复制工作副本。
  if (cwd) await stageWorkdir(cwd, work, { maxBytes, maxFiles, signal });
  const args = nodeArgs(stage, network, '', platformName, nodeFlags);
  if (network) args.push(path.join(stage, 'channel.cjs'));
  args.push(path.join(stage, 'code', m.entry));
  const env = { SystemRoot: process.env.SystemRoot, VPSC_BOX_PARENT: String(process.pid) };
  return { cmd: account.helper(dataDir), args: ['--plugin', String(timeoutMs), '--cwd', stage, '--', exe, ...args],
    account: true, env, cwd: dataDir, work };
}

async function runSandbox(m, files, input, {
  dataDir, secrets, timeoutMs = 30000, signal,
  platformName = process.platform, maxBytes = STAGE_MAX_BYTES, maxFiles = STAGE_MAX_FILES,
  now = Date.now, staleMs = STALE_STAGE_MS, winBox = null, invokeImpl = invoke, linuxModeImpl = linuxMode,
  nodeFlags = process.allowedNodeEnvironmentFlags,
} = {}) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647) throw Error('插件时限无效');
  if (signal?.aborted) throw abortError();
  const request = requestFor(m, input, secrets);
  const cwd = m.permissions.fs === 'workdir-read' ? request.cwd : '';
  if (m.permissions.fs === 'workdir-read' && (!cwd || !path.isAbsolute(cwd) || !fs.lstatSync(cwd).isDirectory()))
    throw Error('验证器需要本机工作副本');
  if (cwd && platform.inside(dataDir, cwd)) throw Error('工作副本不能包含控制面数据目录');
  const stageKey = dataDir ? (process.platform === 'win32' ? path.resolve(dataDir).toLowerCase() : path.resolve(dataDir)) : '';
  if (stageKey && !cleanedStageDirs.has(stageKey)) {
    cleanedStageDirs.add(stageKey);
    await cleanStaleStages(dataDir, { now, staleMs }).catch(() => { /* 启动清理失败不阻断本次运行 */ });
  }
  const stage = await fsp.mkdtemp(path.join(dataDir, '.plugin-'));
  try {
    for (const [name, bytes] of files) {
      if (signal?.aborted) throw abortError();
      const file = path.join(stage, 'code', filePath(name));
      await fsp.mkdir(path.dirname(file), { recursive: true });
      await fsp.writeFile(file, bytes, { flag: 'wx', mode: 0o600 }); // guard:ok 仅本次运行可见的已验签文件副本
    }
    if (platformName === 'linux' || m.permissions.net.length)
      await fsp.copyFile(path.join(__dirname, 'plugin-channel.js'), path.join(stage, 'channel.cjs'));
    const launch = await command(stage, dataDir, m, cwd, timeoutMs, {
      platformName, maxBytes, maxFiles, signal, linuxModeImpl, winBox, nodeFlags,
    });
    return await invokeImpl(launch, { ...request, cwd: launch.work }, m.permissions.net, timeoutMs, signal);
  } finally { await fsp.rm(stage, { recursive: true, force: true, maxRetries: 3 }); }
}

module.exports = {
  runSandbox, allowedTarget, requestFor, stageWorkdir, cleanStaleStages,
  STAGE_MAX_BYTES, STAGE_MAX_FILES, STALE_STAGE_MS,
};
