'use strict';
// 常驻 PowerShell（只在 Windows 上用）：每次单独起 powershell.exe 要 ~2 秒，回环启动时连着起十几次，
// 窗口白屏、控制面晚 30 多秒才连上（12-15 实测）。改成每个进程只起一个，后面的调用 2–4 毫秒。
// 跑的还是原来那几个 .ps1、参数一样（见 ps-host.ps1），ACL / 令牌的核验一条没改。
// 调用方要同步结果：PowerShell 挂在一个工作线程上，主线程用 Atomics.wait 等回话。
// 常驻进程起不来、死掉或等太久，就停用它，这次和以后都按老办法每次单独起。
const path = require('path');
const { execFileSync } = require('child_process');

const PS_EXE = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const HOST_PS1 = path.join(__dirname, 'ps-host.ps1');
const WAIT_MS = 90e3;
const ARGS = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File'];

// 从 PowerShell 7 里启动时会继承 pwsh 的 PSModulePath，5.1 按它找模块会失败（同 local/win-ps.js）。
function cleanEnv() {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.toLowerCase() === 'psmodulepath') delete env[k];
  return env;
}

const WORKER = `
const { workerData: { flag, port, exe, args, env } } = require('worker_threads');
const { spawn } = require('child_process');
const signal = () => { Atomics.store(flag, 0, 1); Atomics.notify(flag, 0); };
let dead = false;
const die = () => { if (dead) return; dead = true; port.postMessage({ dead: true }); signal(); port.close(); };
const p = spawn(exe, args, { env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
p.on('error', die); p.on('exit', die); p.stdin.on('error', die);
const waiting = [];
let buf = '';
p.stdout.setEncoding('latin1');
p.stdout.on('data', (d) => {
  buf += d;
  for (let i; (i = buf.indexOf('\\n')) >= 0;) {
    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
    if (!line.startsWith('@@PSHOST ') || line === '@@PSHOST ready') continue;
    const id = waiting.shift();
    let r;
    try { r = JSON.parse(Buffer.from(line.slice(9), 'base64').toString('utf8')); } catch { return die(); }
    port.postMessage({ id, code: r.code, out: String(r.out ?? ''), err: String(r.err ?? '') }); signal();
  }
});
port.on('message', (m) => { if (dead) return; waiting.push(m.id); p.stdin.write(m.line + '\\n'); });
`;

let host = null, off = process.platform !== 'win32' || process.env.VPSC_PS_ONESHOT === '1', seq = 0;
function start() {
  if (host || off) return host;
  try {
    const { Worker, MessageChannel } = require('worker_threads');
    const flag = new Int32Array(new SharedArrayBuffer(4));
    const { port1, port2 } = new MessageChannel();
    const worker = new Worker(WORKER, { eval: true, transferList: [port2], workerData: { flag, port: port2, exe: PS_EXE, args: [...ARGS, HOST_PS1], env: cleanEnv() } });
    worker.unref();
    worker.on('error', () => { off = true; });
    host = { worker, port: port1, flag };
  } catch { off = true; }
  return host;
}
function stop() {
  off = true;
  const h = host; host = null;
  if (h) { try { h.port.close(); } catch {} h.worker.terminate().catch(() => {}); }
}

// 等常驻进程这一单的回话；没等到（进程死了 / 超时）返回 null。
function ask(h, script, args, input) {
  const { receiveMessageOnPort } = require('worker_threads');
  const id = ++seq;
  Atomics.store(h.flag, 0, 0);
  h.port.postMessage({ id, line: Buffer.from(JSON.stringify({ script, args, input: input == null ? '' : String(input) })).toString('base64') });
  const until = Date.now() + WAIT_MS;
  for (;;) {
    const m = receiveMessageOnPort(h.port);
    if (m) {
      if (m.message.dead) return null;
      if (m.message.id === id) return m.message;
      continue;
    }
    const left = until - Date.now();
    if (left <= 0) return null;
    Atomics.wait(h.flag, 0, 0, left);
    Atomics.store(h.flag, 0, 0);
  }
}

function oneShot(script, args, input) {
  return execFileSync(PS_EXE, [...ARGS, script, ...args], { env: cleanEnv(), windowsHide: true, input, stdio: ['pipe', 'pipe', 'pipe'], encoding: 'utf8', maxBuffer: 4 << 20 });
}

// 跑一个 .ps1，返回标准输出（字符串）。失败时抛的错和 execFileSync 一样带 status / stdout / stderr。
function run(script, args = [], input) {
  const h = start();
  if (h) {
    const r = ask(h, script, args, input);
    if (r) {
      if (r.code === 0) return r.out;
      throw Object.assign(new Error('Command failed: ' + [PS_EXE, ...ARGS, script, ...args].join(' ') + '\n' + r.err), { status: r.code, stdout: r.out, stderr: r.err });
    }
    stop();
  }
  return oneShot(script, args, input);
}

// 只走常驻进程、不退回每次单独起（调用方自己决定退不退、多久退一次）：常驻进程起不来 / 死了 / 脚本出错都返回 null。
function tryRun(script, args = [], input) {
  const h = start();
  if (!h) return null;
  const r = ask(h, script, args, input);
  if (!r) { stop(); return null; }
  return r.code === 0 ? r.out : null;
}

module.exports = { run, tryRun, stop, PS_EXE };
