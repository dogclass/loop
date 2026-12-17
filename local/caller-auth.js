'use strict';
const fs = require('fs');
const path = require('path');
const platform = require('../remote/platform/index.js');
const crypto = require('crypto');

const random = () => crypto.randomBytes(32).toString('hex');
const mac = (key, ...fields) => crypto.createHmac('sha256', key).update(JSON.stringify(fields)).digest('hex');
function equal(value, expected) {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
    && value.length === expected.length && crypto.timingSafeEqual(Buffer.from(value), Buffer.from(expected));
}

// 走常驻 PowerShell（remote/platform/ps-host.js）：同一个 caller-token.ps1、同样的参数，只是不再每次新起进程（每次 ~2 秒）。
function runSecretTool(file, flags) {
  return require('../remote/platform/ps-host.js').run(path.join(__dirname, 'caller-token.ps1'), [file, ...flags]).trim();
}
// 随机目录创建时即为私有；PowerShell 只返回 ASCII 后缀，中文路径不经过控制台编码。
function privateTempDir(prefix) {
  if (process.platform !== 'win32') return fs.mkdtempSync(prefix);
  const suffix = runSecretTool(prefix, ['-PrivateDirectory']);
  if (!/^[0-9a-f]{32}$/.test(suffix)) throw new Error('创建私有目录失败');
  return prefix + suffix;
}

function readSecret(dir, name, create, seal = false) {
  const file = path.join(dir, name);
  let key;
  if (process.platform === 'win32') {
    key = runSecretTool(file, [...(create ? ['-Create'] : []), ...(seal ? ['-Seal'] : [])]);
  } else {
    if (create && !fs.existsSync(file)) {
      // 两个启动器可能同时运行，只发布写完整的文件，绝不覆盖另一个进程的令牌。
      const tmp = file + '.' + random();
      fs.writeFileSync(tmp, random(), { flag: 'wx', mode: 0o600 }); // guard:ok 先写临时文件再硬链接发布，本身就是原子的
      try { fs.linkSync(tmp, file); } catch (e) { if (e.code !== 'EEXIST') throw e; }
      finally { fs.unlinkSync(tmp); }
    }
    const fd = platform.openNoFollow(file, fs.constants.O_RDONLY);
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile() || !platform.privateOwner(st) || st.size > 128) throw new Error('调用令牌文件权限或格式不安全');
      key = fs.readFileSync(fd, 'utf8').trim();
    } finally { fs.closeSync(fd); }
  }
  if (!/^[0-9a-f]{64}$/.test(key)) throw new Error('调用令牌文件格式不对');
  return key;
}

const readToken = (dir, create = false) => readSecret(dir, 'caller.token', create);

// 探测端口时只发送本次挑战的签名。即使端口被冒占，对方也得不到脚本令牌或可用的启动票。
async function existingInstance(port, edition, key, open = false) {
  const nonce = random(), action = open ? 'open-window' : 'probe';
  const response = await fetch('http://127.0.0.1:' + port + '/api/hello', {
    redirect: 'error', signal: AbortSignal.timeout(3000),
    headers: { 'x-vpsc-nonce': nonce, 'x-vpsc-action': action, 'x-vpsc-proof': mac(key, 'client', nonce, edition, Number(port), action) },
  });
  if (!response.ok) throw new Error('已有实例认证失败');
  const h = await response.json();
  if (h.app !== 'vps-console' || h.edition !== edition || !equal(h.proof, mac(key, 'server', nonce, edition, Number(port), action, h.version, h.salt))) throw new Error('已有实例签名不对');
  return { version: h.version };
}

function callerAuth(dir, edition, port) {
  const key = readToken(dir, true);
  // cookie 不按端口隔离。使用本安装独有的回环域名，避免访问普通 localhost 服务时把会话送过去。
  const hostname = 'vpsc-' + mac(key, 'browser-host', edition, Number(port)).slice(0, 32) + '.localhost';
  const cookie = 'vpsc_' + edition + '_' + port;
  // 会话只活在本进程。重启使旧 cookie 一起失效，同一浏览器内多个窗口可以共享它。
  let session = random();
  const tickets = new Map();
  function issue() {
    const ticket = random();
    const now = Date.now();
    for (const [k, until] of tickets) if (until <= now) tickets.delete(k);
    if (tickets.size >= 64) tickets.delete(tickets.keys().next().value);
    tickets.set(ticket, now + 60000);
    return ticket;
  }
  function consume(ticket) {
    const until = tickets.get(ticket);
    tickets.delete(ticket);
    return until > Date.now();
  }
  const url = (ticket) => 'http://' + hostname + ':' + port + '/launch?ticket=' + ticket;
  const cli = (req) => equal(req.headers['x-vpsc-caller'], key);
  function authorized(req) {
    if (cli(req)) return true;
    if (req.headers.host?.split(':')[0] !== hostname) return false;
    return (req.headers.cookie || '').split(';').some((s) => {
      const part = s.trim();
      return part.startsWith(cookie + '=') && equal(part.slice(cookie.length + 1), session);
    });
  }
  function hello(req, version) {
    const nonce = req.headers['x-vpsc-nonce'], action = req.headers['x-vpsc-action'];
    if (!/^[0-9a-f]{64}$/.test(nonce) || !['open-window', 'probe'].includes(action) || !equal(req.headers['x-vpsc-proof'], mac(key, 'client', nonce, edition, Number(port), action))) return null;
    const salt = random();
    return { app: 'vps-console', edition, version, salt, proof: mac(key, 'server', nonce, edition, Number(port), action, version, salt) };
  }
  function renew(req, res) {
    const browser = authorized(req) && !cli(req);
    session = random(); tickets.clear();
    if (browser) res.setHeader('set-cookie', cookieValue());
  }
  const cookieValue = () => cookie + '=' + session + '; Path=/; HttpOnly; SameSite=Strict';
  const browserCookie = (url) => ({ name: cookie, value: session, url, path: '/', httpOnly: true, sameSite: 'Strict' });
  return { hostname, browserCookie, renew, diagnosticHeaders: { 'x-vpsc-caller': key }, authorized, cli, hello, issue, consume, url, cookie: cookieValue,
    existing: (open) => existingInstance(port, edition, key, open) };
}
module.exports = { callerAuth, existingInstance, readToken, readSecret, privateTempDir };
