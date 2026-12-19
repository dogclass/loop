'use strict';
// ============================================================================
// 工作台：CloudCLI（github.com/siteboon/claudecodeui，npm 包 @cloudcli-ai/cloudcli）
//
//   - 装在 ~/vps-console/cloudcli，用自带的 Node 22（~/vps-console/node22），不碰系统 Node 18
//   - systemd 用户服务 vpsc-cloudcli，只听 127.0.0.1:3001；不开机自启，进工作台时才拉起
//   - 主目录（WORKSPACES_ROOT）下每个子目录登记成一个项目；用户在界面里归档掉的不会再加回来
//   - 自动登录：首次启动时用随机密码注册唯一用户（存 ~/.config/vpsc/workbench.json），
//     之后每次登录拿 token，经 dist/vpsc-login.html 写进 CloudCLI 页面的 localStorage
//   - 聊天记录：每分钟把主目录下的会话（所有账号）导出成 Markdown，放进对应项目的 .chats/
//   - 前置代理 127.0.0.1:3002（本机隧道 13001 接这里）：原样转发到 CloudCLI，只多做三件事——
//       往页面里插 /vpsc/bar.js（左下角账号卡片 + 输入框旁的上下文余量）、
//       提供 /vpsc/api/*（账号列表 / 余量 / 切换账号，凭 CloudCLI 的登录 token）、
//       提供 /vpsc-login.html（自动登录）。不改 CloudCLI 安装目录里的任何文件，升级不受影响
//   - 多账号：CLAUDE_CLI_PATH 指向 claude-wb.sh，它按 ~/.config/vpsc/wb-account 选账号
// ============================================================================
const http = require('http');
const net = require('net');
const { hostOk } = require('./gate.js');
const bjt = require('./time.js'); // 北京时间格式化（VPS 系统时区不一定是北京）
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { writeJson, writeText } = require('./jsonfile.js');

const HOME = os.homedir();
const APP = path.join(HOME, 'vps-console');
const BIN = path.join(APP, 'cloudcli', 'bin', 'cloudcli');
const PORT = 3001;
const PROXY_PORT = 3002;
const WEB = path.join(APP, 'web');
const NAME_RE = /^[A-Za-z0-9_-]{1,40}$/;
const UNIT = 'vpsc-cloudcli';
const CHAT_DIR = '.chats';

// 文件管理、工作台和聊天附件共用同一条真实路径边界。root 是已经核实过的根。
async function realInside(root, p) {
  const real = await fsp.realpath(path.resolve(root, p || '.'));
  if (real !== root && !real.startsWith(root + path.sep)) throw Object.assign(new Error('路径超出允许的目录'), { status: 403 });
  return real;
}
async function workRoot(home, candidate) {
  const r = await realInside(home, candidate);
  if (!(await fsp.stat(r)).isDirectory()) throw new Error('不是目录：' + r);
  return r;
}

module.exports = function workbench({ run, CONF_DIR, listSlotNames, slotPaths, slotInfo, usage, tmuxLinks }) {
  const CONF = path.join(CONF_DIR, 'workbench.json');
  const ACCOUNT = path.join(CONF_DIR, 'wb-account');
  const ENV = path.join(CONF_DIR, 'cloudcli.env');

  // ---- 配置：{ root, user, pass, synced: [路径], chats: { 会话文件: { mtime, file } } }
  let conf = null;
  function load() {
    if (!conf) { try { conf = JSON.parse(fs.readFileSync(CONF, 'utf8')); } catch { conf = {}; } }
    conf.synced = conf.synced || [];
    conf.chats = conf.chats || {};
    return conf;
  }
  function save() {
    if (!writeJson(CONF, conf)) throw new Error('工作台配置保存失败');
  }
  const defaultRoot = path.join(HOME, 'work');
  const root = () => workRoot(HOME, load().root || defaultRoot);

  async function active() { return (await run('systemctl', ['--user', 'is-active', UNIT])).stdout.trim() === 'active'; }

  function api(p, { method = 'GET', body, token, timeout = 15e3 } = {}) {
    return new Promise((resolve, reject) => {
      const data = body ? Buffer.from(JSON.stringify(body)) : null;
      const headers = {};
      if (data) { headers['content-type'] = 'application/json'; headers['content-length'] = data.length; }
      if (token) headers.authorization = 'Bearer ' + token;
      const r = http.request({ host: '127.0.0.1', port: PORT, path: p, method, headers, timeout }, (res) => {
        let s = ''; res.setEncoding('utf8');
        res.on('data', (d) => { s += d; });
        res.on('end', () => { let j = null; try { j = JSON.parse(s); } catch { /* 非 JSON */ } resolve({ status: res.statusCode, json: j }); });
      });
      r.on('timeout', () => r.destroy(new Error('CloudCLI 没响应')));
      r.on('error', reject);
      if (data) r.write(data);
      r.end();
    });
  }

  // ---------------------------------------------------------------- 前置代理（3002 → CloudCLI 3001）
  // 自动登录页：token 放 # 后面（不进日志），写进 localStorage 后跳到 to（默认首页）
  const LOGIN_HTML = '<!doctype html><meta charset="utf-8"><title>登录中…</title><script>\n'
    + 'var to = "/"; try { var h = new URLSearchParams(location.hash.slice(1)); var t = h.get("t");\n'
    + '  if (t && /^[A-Za-z0-9_.-]+$/.test(t)) localStorage.setItem("auth-token", t);\n'
    // 本机终端（ttyd）隧道端口：工作台里的「反重力」面板用它开终端
    + '  var tp = h.get("tp"); if (tp && /^[0-9]{2,5}$/.test(tp)) localStorage.setItem("vpsc-ttyd", tp);\n'
    + '  var g = h.get("to") || ""; if (/^\\/(?!\\/)[\\w\\/.-]*$/.test(g)) to = g; } catch (e) { /* 浏览器禁用存储时仍须清除含令牌的片段，跳到工作台手动登录 */ }\n'
    + 'history.replaceState(null, "", to); location.replace(to);\n'
    + '</script>\n';
  const BAR_TAG = '<script src="/vpsc/bar.js" defer></script>';

  function currentAccount() {
    try { const s = fs.readFileSync(ACCOUNT, 'utf8').trim(); return NAME_RE.test(s) ? s : 'default'; } catch { return 'default'; }
  }

  // /vpsc/api 只认 CloudCLI 的登录 token（向 CloudCLI 核一次，5 分钟内不再核）
  const goodTokens = new Map();
  async function authed(req) {
    const m = /^Bearer\s+([A-Za-z0-9_.-]+)$/.exec(req.headers.authorization || '');
    if (!m) return false;
    const now = Date.now();
    if ((goodTokens.get(m[1]) || 0) > now) return true;
    const r = await api('/api/auth/user', { token: m[1], timeout: 5e3 }).catch(() => null);
    if (!r || r.status !== 200) return false;
    if (goodTokens.size > 20) goodTokens.clear();
    goodTokens.set(m[1], now + 300e3);
    return true;
  }
  function reply(res, code, body) {
    const b = Buffer.from(JSON.stringify(body));
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'content-length': b.length, 'cache-control': 'no-store' });
    res.end(b);
  }
  function readBody(req) {
    return new Promise((resolve) => {
      let s = ''; req.setEncoding('utf8');
      req.on('data', (d) => { s += d; if (s.length > 4096) req.destroy(); });
      req.on('end', () => { try { resolve(JSON.parse(s || '{}')); } catch { resolve({}); } });
      req.on('error', () => resolve({}));
    });
  }

  async function handleApi(req, res, u) {
    // 浏览器同源请求才放行（带 Origin 时必须是本页面自己的地址）
    if (req.headers.origin && req.headers.origin !== 'http://' + req.headers.host) return reply(res, 403, { error: 'cross-origin' });
    if (!(await authed(req))) return reply(res, 401, { error: '工作台登录已失效，点控制台里的「刷新」' });
    const p = u.pathname.slice('/vpsc/api'.length);
    if (p === '/accounts' && req.method === 'GET') {
      const names = await listSlotNames();
      return reply(res, 200, { current: currentAccount(), accounts: await Promise.all(names.map(slotInfo)) });
    }
    if (p === '/usage' && req.method === 'GET') {
      const slot = u.searchParams.get('slot') || 'default';
      if (!NAME_RE.test(slot)) return reply(res, 400, { error: 'bad slot' });
      return reply(res, 200, await usage(slot, u.searchParams.get('force') === '1'));
    }
    if (p === '/account' && req.method === 'POST') {
      const { slot } = await readBody(req);
      if (!(await listSlotNames()).includes(slot)) return reply(res, 400, { error: '没有这个账号' });
      if (!writeText(ACCOUNT, slot + '\n')) throw new Error('工作台账号保存失败');
      return reply(res, 200, { ok: true, current: slot });
    }
    // 反重力抽屉里的链接（登录链接拆成几行没法拖选）：只给工作台自己开的 wbag- 会话
    if (p === '/links' && req.method === 'GET') {
      const name = u.searchParams.get('name') || '';
      if (!/^wbag-[a-z0-9]{1,13}$/.test(name)) return reply(res, 400, { error: 'bad name' });
      try { return reply(res, 200, { links: await tmuxLinks(name) }); } catch (e) { return reply(res, e.status || 500, { error: e.message }); }
    }
    return reply(res, 404, { error: 'not found' });
  }

  function proxy(req, res) {
    const headers = { ...req.headers };
    // 页面导航请求：要拿到未压缩的 HTML 才能插脚本
    const inject = req.method === 'GET' && !/^\/(api|assets|ws|socket)/.test(req.url) && /text\/html/.test(req.headers.accept || '');
    if (inject) { delete headers['accept-encoding']; delete headers['if-none-match']; delete headers['if-modified-since']; }
    const up = http.request({ host: '127.0.0.1', port: PORT, method: req.method, path: req.url, headers }, (ur) => {
      if (inject && ur.statusCode === 200 && /text\/html/.test(ur.headers['content-type'] || '')) {
        const chunks = [];
        ur.on('data', (c) => chunks.push(c));
        ur.on('end', () => {
          let html = Buffer.concat(chunks).toString('utf8');
          if (!html.includes('/vpsc/bar.js')) html = html.replace(/<\/head>/i, BAR_TAG + '</head>');
          const h = { ...ur.headers };
          delete h.etag; delete h['content-encoding'];
          h['content-length'] = Buffer.byteLength(html);
          res.writeHead(200, h); res.end(html);
        });
        ur.on('error', () => res.destroy());
        return;
      }
      res.writeHead(ur.statusCode, ur.headers);
      ur.pipe(res);
    });
    up.on('error', () => {
      if (res.headersSent) return res.destroy();
      res.writeHead(502, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><meta charset="utf-8"><p style="font:15px sans-serif;padding:40px">工作台没在运行：回到控制台点「启动工作台」。</p>');
    });
    res.on('close', () => { if (!res.writableFinished) up.destroy(); });
    req.pipe(up);
  }

  const proxyServer = http.createServer((req, res) => {
    // DNS 重绑定：别的网站把域名解析成 127.0.0.1 后 Host 是它自己的域名（见 gate.js）
    if (!hostOk(req.headers.host)) return reply(res, 403, { error: 'bad host' });
    let u; try { u = new URL(req.url, 'http://x'); } catch { return reply(res, 400, { error: 'bad url' }); }
    if (u.pathname === '/vpsc-login.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(LOGIN_HTML);
    }
    if (u.pathname === '/vpsc/bar.js') {
      return fs.readFile(path.join(WEB, 'wb-bar.js'), (err, b) => {
        if (err) { res.writeHead(404); return res.end(); }
        res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache', 'content-length': b.length });
        res.end(b);
      });
    }
    if (u.pathname.startsWith('/vpsc/api/')) {
      return handleApi(req, res, u).catch((e) => { if (!res.headersSent) reply(res, 500, { error: String(e.message || e) }); });
    }
    proxy(req, res);
  });
  // WebSocket（聊天、终端）：握手原样转给 CloudCLI，之后两头直接对接
  proxyServer.on('upgrade', (req, sock, head) => {
    if (!hostOk(req.headers.host)) return sock.destroy();
    const up = net.connect(PORT, '127.0.0.1', () => {
      let s = `${req.method} ${req.url} HTTP/1.1\r\n`;
      for (let i = 0; i < req.rawHeaders.length; i += 2) s += `${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}\r\n`;
      up.write(s + '\r\n');
      if (head && head.length) up.write(head);
      sock.pipe(up); up.pipe(sock);
    });
    const kill = () => { sock.destroy(); up.destroy(); };
    up.on('error', kill); sock.on('error', kill); up.on('close', kill); sock.on('close', kill);
  });
  // 经 SSH 隧道：服务端的 keep-alive 要比本机连接池闲置时间长（同 agent 的教训）
  proxyServer.keepAliveTimeout = 75e3;
  proxyServer.headersTimeout = 80e3;
  proxyServer.requestTimeout = 0;
  proxyServer.on('error', (e) => console.error('workbench proxy:', e.message));
  proxyServer.listen(PROXY_PORT, '127.0.0.1');

  function envQuote(v) { return '"' + String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"'; }

  async function waitUp(ms = 25e3) {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      try { const r = await api('/api/auth/status', { timeout: 2e3 }); if (r.status === 200) return r.json; } catch { /* 还没起来 */ }
      await new Promise((r) => setTimeout(r, 400));
    }
    throw new Error('CloudCLI 启动超时，看 journalctl --user -u ' + UNIT);
  }

  // 拿 token：没用户就注册（单用户系统），有就用存的密码登录
  async function login() {
    const c = load();
    const st = await waitUp();
    if (st && st.needsSetup) {
      c.user = 'dev';
      c.pass = crypto.randomBytes(18).toString('base64url');
      save();
      const r = await api('/api/auth/register', { method: 'POST', body: { username: c.user, password: c.pass } });
      if (!r.json || !r.json.token) throw new Error('注册工作台用户失败：' + ((r.json && r.json.error) || r.status));
      return r.json.token;
    }
    if (!c.user || !c.pass) return null; // 用户是别处建的：让页面自己显示登录框
    const r = await api('/api/auth/login', { method: 'POST', body: { username: c.user, password: c.pass } });
    return (r.json && r.json.token) || null;
  }

  // 主目录下的子目录 → 项目。只加没登记过的；用户归档/删掉的（在 synced 里）不再加回来
  async function syncProjects(token) {
    const c = load();
    const r = await api('/api/projects?skipSync=1', { token });
    if (r.status !== 200 || !Array.isArray(r.json)) return { added: 0 };
    const have = new Set(r.json.map((p) => p.fullPath || p.path));
    let added = 0;
    let ents = [];
    const dir = await root();
    try { ents = await fsp.readdir(dir, { withFileTypes: true }); } catch { return { added: 0 }; }
    for (const e of ents) {
      if (!e.isDirectory() || e.name.startsWith('.') || e.name === 'node_modules') continue;
      const p = path.join(dir, e.name);
      if (have.has(p)) { if (!c.synced.includes(p)) c.synced.push(p); continue; }
      if (c.synced.includes(p)) continue;
      const cr = await api('/api/projects/create-project', { method: 'POST', token, body: { path: p } });
      if (cr.json && cr.json.success) { added++; c.synced.push(p); }
    }
    save();
    return { added };
  }

  async function status() {
    const installed = fs.existsSync(BIN);
    const running = installed && await active();
    let mem = null;
    if (running) {
      const r = await run('systemctl', ['--user', 'show', UNIT, '-p', 'MemoryCurrent', '--value']);
      const b = Number(r.stdout.trim()); if (b > 0 && b < 1e13) mem = Math.round(b / 2 ** 20);
    }
    const dir = await root().catch((e) => {
      if (e.code === 'ENOENT' && !load().root) return defaultRoot; // 首次使用，目录还没建
      throw e;
    });
    return { installed, running, root: dir, port: PORT, proxyPort: PROXY_PORT, account: currentAccount(), mem, chats: Object.values(load().chats).filter((x) => x.file).length };
  }

  async function start(newRoot) {
    if (!fs.existsSync(BIN)) throw new Error('VPS 上还没装 CloudCLI：本机运行 部署到VPS.cmd');
    const c = load();
    if (!newRoot && !c.root) await fsp.mkdir(defaultRoot).catch((e) => { if (e.code !== 'EEXIST') throw e; });
    const r = newRoot ? await workRoot(HOME, path.resolve(newRoot.replace(/^~(?=\/|$)/, HOME))) : await root();
    const changed = r !== (c.root || defaultRoot);
    if (!c.root || changed) { c.root = r; c.synced = []; save(); }
    if (!writeText(ENV, `WORKSPACES_ROOT=${envQuote(r)}\n`)) throw new Error('工作台环境文件保存失败');
    const on = await active();
    if (!on || changed) {
      const r = await run('systemctl', ['--user', on ? 'restart' : 'start', UNIT], { timeout: 30e3 });
      if (r.code !== 0) throw new Error('启动失败：' + (r.stderr.trim() || r.stdout.trim()));
    }
    const token = await login();
    const sync = token ? await syncProjects(token) : { added: 0 };
    exportChats().catch(() => {});
    return { ...(await status()), token, added: sync.added };
  }

  async function stop() {
    await run('systemctl', ['--user', 'stop', UNIT], { timeout: 30e3 });
    return status();
  }

  // ---------------------------------------------------------------- 聊天记录 → 项目/.chats/*.md
  const clip = (s, n) => (s.length > n ? s.slice(0, n) + '…' : s);
  const hhmm = (ts) => bjt.mdhm(ts).replace('-', '/'); // 11/28 14:05
  function toolLine(t) {
    const i = t.input || {};
    const arg = i.command || i.file_path || i.path || i.pattern || i.url || i.query || i.description || i.prompt || '';
    return `> 🔧 **${t.name}**${arg ? ' `' + clip(String(arg).replace(/\s+/g, ' ').replace(/`/g, "'"), 160) + '`' : ''}`;
  }
  function textOf(content) {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    return content.map((c) => (c.type === 'text' ? c.text : c.type === 'image' ? '[图片]' : '')).filter(Boolean).join('\n\n');
  }
  // 斜杠命令在记录里是 <command-name>/x</command-name> 这种；本地命令的输出不导出
  function cleanUser(s) {
    if (/^<local-command-(stdout|stderr|caveat)>/.test(s.trim())) return '';
    const cmd = s.match(/<command-name>([^<]*)<\/command-name>/);
    if (cmd) { const a = s.match(/<command-args>([\s\S]*?)<\/command-args>/); return cmd[1] + (a && a[1].trim() ? ' ' + a[1].trim() : ''); }
    return s.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();
  }

  function render(lines, file, slot) {
    let title = '', cwd = '', sid = path.basename(file, '.jsonl'), first = '', last = '';
    const out = [];
    let lastRole = '';
    for (const l of lines) {
      let o; try { o = JSON.parse(l); } catch { continue; }
      if (o.customTitle || o.aiTitle) title = o.customTitle || o.aiTitle;
      else if (o.type === 'summary' && o.summary && !title) title = o.summary;
      if (o.cwd && !cwd) cwd = o.cwd;
      if ((o.type !== 'user' && o.type !== 'assistant') || o.isSidechain || o.isMeta || !o.message) continue;
      if (o.timestamp) { if (!first) first = o.timestamp; last = o.timestamp; }
      const m = o.message;
      if (o.type === 'user') {
        const t = cleanUser(textOf(m.content));
        if (!t) continue; // 纯工具结果
        if (!title) title = clip(t.replace(/\s+/g, ' '), 40);
        out.push(`\n### 🧑 我 · ${hhmm(o.timestamp)}\n\n${t}\n`);
        lastRole = 'user';
      } else {
        const parts = [];
        for (const c of Array.isArray(m.content) ? m.content : [{ type: 'text', text: String(m.content || '') }]) {
          if (c.type === 'text' && c.text.trim()) parts.push(c.text.trim());
          else if (c.type === 'tool_use') parts.push(toolLine(c));
        }
        if (!parts.length) continue;
        // 同一轮 Claude 的多条消息并成一段，不重复标题
        if (lastRole !== 'assistant') out.push(`\n### 🤖 Claude · ${hhmm(o.timestamp)}\n`);
        out.push('\n' + parts.join('\n\n') + '\n');
        lastRole = 'assistant';
      }
    }
    const head = `# ${title || '（无标题）'}\n\n`
      + `- 会话 \`${sid}\` · 账号 ${slot} · 目录 \`${cwd}\`\n`
      + `- ${hhmm(first)} → ${hhmm(last)}\n`
      + `- 接着聊：在这个目录运行 \`claude --resume ${sid}\`，或在工作台里点开这个会话\n`;
    return { title, cwd, first, md: head + out.join('') };
  }

  const safeName = (s) => s.replace(/[\\/:*?"<>|\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40) || '会话';
  // 聊天里常贴密钥、口令：.chats 默认不让 git 带走（.gitignore 已存在就不动，想提交就把它清空）
  const guarded = new Set();
  let oldFixed = false;
  async function guardDir(dir) {
    if (guarded.has(dir)) return;
    guarded.add(dir);
    await fsp.writeFile(path.join(dir, '.gitignore'), '# VPS 控制台导出的聊天记录，默认不进 git；想提交就清空这个文件\n*\n', { flag: 'wx', mode: 0o644 }).catch(() => {}); // guard:ok 导出目录的初始忽略规则，必须用 wx 独占新建，不能替换用户已有的规则
  }
  let exporting = false;
  async function exportChats(now) { // now = 手动点「导出」：正在聊的会话也马上导
    if (exporting) return; exporting = true;
    try {
      const c = load(); const R = await root(); let dirty = false;
      const seen = new Set();
      for (const slot of await listSlotNames()) {
        const pdir = path.join(slotPaths(slot).dir, 'projects');
        let projs = []; try { projs = await fsp.readdir(pdir); } catch { continue; }
        for (const pj of projs) {
          // 其它账号目录里链到默认账号的项目（claude-wb.sh 建的）：同一批文件，不重复导出
          if (slot !== 'default' && (await fsp.lstat(path.join(pdir, pj)).catch(() => null))?.isSymbolicLink()) continue;
          let files = []; try { files = (await fsp.readdir(path.join(pdir, pj))).filter((f) => f.endsWith('.jsonl')); } catch { continue; }
          for (const f of files) {
            const full = path.join(pdir, pj, f);
            seen.add(full);
            const st = await fsp.stat(full).catch(() => null); if (!st) continue;
            const rec = c.chats[full] || {};
            if (rec.mtime === st.mtimeMs && rec.root === R) continue;
            // 正在聊的会话每分钟都在变：等它停 2 分钟再导出，不用每分钟把几十 MB 重读重渲一遍
            if (!now && Date.now() - st.mtimeMs < 120e3) continue;
            await new Promise((r) => setImmediate(r)); // 渲染是同步的，文件之间让一下，agent 的心跳和请求不被卡住
            const r = render((await fsp.readFile(full, 'utf8')).split('\n'), full, slot);
            const msgs = (r.md.match(/^### /gm) || []).length;
            const abs = path.isAbsolute(r.cwd || '') ? path.resolve(r.cwd) : '';
            let cwd = abs && await realInside(R, abs).catch((e) => (e.code === 'ENOENT' ? '' : null));
            // 会话目录（多半是子目录）后来删了：项目那一层还在就照旧导出到那里
            if (cwd === '' && abs.startsWith(R + path.sep)) cwd = await realInside(R, path.relative(R, abs).split(path.sep)[0]).catch(() => null);
            if (!cwd || msgs === 0) { c.chats[full] = { mtime: st.mtimeMs, root: R }; dirty = true; continue; }
            // 项目 = 主目录下第一层子目录；直接在主目录里开的会话放主目录的 .chats
            const rel = path.relative(R, cwd).split(path.sep)[0];
            const proj = rel ? path.join(R, rel) : R;
            const dir = path.join(proj, CHAT_DIR);
            // 文件名第一次定下来就不变（标题后来改了也不会多出一份）
            let name = rec.root === R && rec.file && path.dirname(rec.file) === dir ? path.basename(rec.file) : null;
            if (!name) {
              const d = new Date(r.first || st.mtimeMs);
              const stamp = bjt.stamp(d, '-', '_', false); // 2026-11-28_1405
              name = `${stamp}_${safeName(r.title)}_${path.basename(f, '.jsonl').slice(0, 8)}.md`;
            }
            await fsp.mkdir(dir, { recursive: true });
            if (await realInside(proj, dir).catch(() => null) !== dir) continue;
            await guardDir(dir);
            const target = path.join(dir, name);
            const tmp = target + '.' + crypto.randomUUID() + '.tmp';
            try { await fsp.writeFile(tmp, r.md, { flag: 'wx', mode: 0o600 }); await fsp.rename(tmp, target); } // guard:ok 聊天 Markdown 导出产物，独占写随机临时文件再改名，大文件异步写以免阻塞心跳
            catch (e) { if (e.code !== 'EEXIST') await fsp.rm(tmp, { force: true }); throw e; }
            c.chats[full] = { mtime: st.mtimeMs, root: R, file: target };
            dirty = true;
          }
        }
      }
      // 已经删掉的会话文件，记录也清掉（不然 workbench.json 只增不减）
      for (const k of Object.keys(c.chats)) if (!seen.has(k) && !fs.existsSync(k)) { delete c.chats[k]; dirty = true; }
      // 以前导出的（加这条规则之前）：补上 .gitignore、改成只给自己读；每次启动只做一遍
      if (!oldFixed) {
        oldFixed = true;
        for (const rec of Object.values(c.chats)) {
          if (!rec.file || path.basename(path.dirname(rec.file)) !== CHAT_DIR ||
              await realInside(R, rec.file).catch(() => null) !== rec.file) continue;
          await guardDir(path.dirname(rec.file));
          await fsp.chmod(rec.file, 0o600).catch(() => {});
        }
      }
      if (dirty) save();
    } finally { exporting = false; }
  }
  // 每分钟导出一次；只有设过主目录（进过工作台）才开始
  setInterval(() => { if (load().root) exportChats().catch(() => {}); }, 60e3).unref();

  return { status, start, stop, exportChats, active };
};

module.exports.realInside = realInside;
module.exports.workRoot = workRoot;
