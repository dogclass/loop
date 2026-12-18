'use strict';
// 只在断网沙箱内运行。插件仍只读一份 stdin JSON、写一份 stdout JSON。
// 有 net 权限时，外层用匿名管道转发 CONNECT 和字节流，不给插件开直连、DNS 或本机监听端口。
// Worker 只负责分流，权限边界在进程外的 bwrap / AppContainer 和控制面的目标检查。
const fs = require('node:fs');
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');
const { Duplex, Readable } = require('node:stream');

function write(fd, data) {
  const buf = Buffer.from(data);
  for (let pos = 0; pos < buf.length;) pos += fs.writeSync(fd, buf, pos, buf.length - pos);
}
// Linux 的子进程管道可能是 socketpair。断网环境中 libuv 无法把它当作网络套接字
// 打开时，仍能按文件描述符读写。保持惰性，入口也可以直接 readFileSync(0)。
function streams() {
  for (const [key, fd] of [['stdin', 0], ['stdout', 1], ['stderr', 2]]) {
    if (!fs.fstatSync(fd).isSocket()) continue;
    const options = { fd, autoClose: false };
    let stream;
    Object.defineProperty(process, key, { configurable: true, enumerable: true, get() {
      return stream ??= fd ? fs.createWriteStream(null, options) : fs.createReadStream(null, options);
    } });
  }
}
function relay() {
  const lines = require('node:readline').createInterface({ input: fs.createReadStream(null, { fd: 0, autoClose: false }) });
  // 显式给 Worker 配预加载会替换默认参数；保留外层文件权限，不能给插件继续开 Worker 的能力。
  const execArgv = process.execArgv.filter(a => a === '--no-warnings' || a === '--experimental-permission' ||
    a === '--permission' || a.startsWith('--allow-fs-read='));
  execArgv.push('--require', __filename);
  let plugin;
  lines.on('line', line => {
    if (plugin) return plugin.postMessage(JSON.parse(line));
    plugin = new Worker(process.argv[2], { execArgv, workerData: line + '\n', stdout: true, stderr: true });
    plugin.stderr.resume(); // 日志可能含密钥，不出沙箱
    plugin.stdout.on('data', bytes => write(1, bytes));
    plugin.on('message', frame => write(2, JSON.stringify(frame) + '\n'));
    plugin.on('error', () => { process.exitCode = 1; });
    plugin.on('exit', code => {
      process.exitCode ||= code;
      write(2, '["done"]\n'); // 让控制面关闭输入管道
    });
  });
}
// Worker 和外层进程共享物理 fd 0，那里还要收网络回包。让流式读取和同步
// readFileSync(0) 消费同一份请求，读完就结束，密钥不经文件、环境或命令行。
function requestStream() {
  const input = new Readable({ read() {} });
  input.fd = 0;
  input.push(Buffer.from(workerData));
  input.push(null);
  Object.defineProperty(process, 'stdin', { configurable: true, enumerable: true, value: input });
  const read = fs.readFileSync;
  fs.readFileSync = (file, options) => {
    if (file !== 0) return read(file, options);
    const bytes = input.read() || Buffer.alloc(0);
    const encoding = typeof options === 'string' ? options : options?.encoding;
    return encoding ? bytes.toString(encoding) : bytes;
  };
  require('node:module').syncBuiltinESMExports();
}
function run() {
  requestStream();
  const pending = new Map();
  let seq = 0;
  const send = frame => parentPort.postMessage(frame);
  parentPort.on('message', ([op, id, data]) => {
    const state = pending.get(id);
    if (!state) return;
    const { stream, resolve, reject } = state;
    if (op === 'ready') { state.open = true; resolve(stream); }
    else if (op === 'data') stream.push(Buffer.from(data, 'base64'));
    else {
      pending.delete(id);
      if (!pending.size) parentPort.unref();
      const error = Error(op === 'denied' ? '不允许连接该主机或端口' : '插件网络连接失败');
      if (!state.open) reject(error);
      else if (op === 'end') stream.push(null);
      else stream.destroy(error);
    }
  });
  parentPort.unref();
  // 例：tls.connect({ socket: await loopConnect('imap.example.com:993'), servername: 'imap.example.com' })
  globalThis.loopConnect = target => new Promise((resolve, reject) => {
    const id = ++seq;
    const stream = new Duplex({
      read() {},
      write(data, _encoding, cb) {
        for (let pos = 0; pos < data.length; pos += 32768) send(['data', id, data.subarray(pos, pos + 32768).toString('base64')]);
        cb();
      },
      final(cb) { send(['end', id]); cb(); },
      destroy(err, cb) {
        if (pending.delete(id)) send(['close', id]);
        if (!pending.size) parentPort.unref();
        cb(err);
      },
    });
    pending.set(id, { resolve, reject, stream });
    parentPort.ref();
    send(['connect', id, target]);
  });
}
if (require.main === module) relay();
else if (process.execArgv.includes(__filename)) {
  if (isMainThread) streams();
  else run();
}
