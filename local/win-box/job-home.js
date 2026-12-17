'use strict';
const { capsOf } = require('../../remote/executor-caps.js');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const platform = require('../../remote/platform/index.js');
const account = require('./account.js');
const { canOpenReadOnly, presets, readKey, storeDir } = require('../../remote/opencode-auth.js');
const { credentialValue } = require('../../remote/flow-private-output.js');
const LIMIT = 1 << 20;

// 有凭据库却不能安全只读打开时直接报错，不悄悄退回可能过期的 auth.json。
// Node 18 没有 node:sqlite（抛 ERR_UNKNOWN_BUILTIN_MODULE）；22.12 以前的实验版会忽略 readOnly，不能拿用户的库试开。
function openStore(database) {
  if (!fs.existsSync(database)) return null;
  if (!canOpenReadOnly) { require('node:sqlite'); throw Error('本机 Node 版本过旧，不能只读打开 OpenCode 凭据库，请升级到 22.12 以上'); }
  return new (require('node:sqlite').DatabaseSync)(database, { readOnly: true });
}

function opencodeEntry(home, provider) {
  if (!provider) return;
  const store = storeDir(home);
  if (Object.hasOwn(presets, provider)) {
    const key = readKey(store, provider);
    return key ? { type: 'api', key } : undefined;
  }
  const database = path.join(store, 'opencode.db');
  const db = openStore(database);
  if (db) {
    try {
      const cols = new Set(db.prepare('PRAGMA table_info(credential)').all().map(c => c.name));
      const key = ['integration_id', 'provider_id', 'provider', 'id'].find(k => cols.has(k));
      if (key) {
        const order = ['active', 'time_created', 'id'].filter(k => cols.has(k)).map(k => k + ' DESC');
        const sql = 'SELECT value FROM credential WHERE ' + key + ' = ?' + (order.length ? ' ORDER BY ' + order.join(', ') : '') + ' LIMIT 1';
        const row = db.prepare(sql).get(provider);
        if (row) {
          const value = JSON.parse(row.value);
          return value.type === 'key' ? { type: 'api', key: value.key } : value;
        }
      }
    } finally { db.close(); }
  }
  const auth = path.join(store, 'auth.json');
  if (!fs.existsSync(auth)) return;
  const entries = JSON.parse(fs.readFileSync(auth, 'utf8').replace(/^\uFEFF/, ''));
  if (Object.hasOwn(entries, provider)) return entries[provider];
}
// 本人存过凭据的全部 provider：单子没指定模型时都交给当单，OpenCode 才会和不隔离时一样挑默认模型
// （只给空凭据它会退回自带的免费线路，12-02 实测报 UnexpectedStatus: 500）。
function opencodeProviders(home) {
  const store = storeDir(home), found = new Set();
  const database = path.join(store, 'opencode.db');
  const db = openStore(database);
  if (db) {
    try {
      const cols = new Set(db.prepare('PRAGMA table_info(credential)').all().map(c => c.name));
      const key = ['integration_id', 'provider_id', 'provider', 'id'].find(k => cols.has(k));
      if (key) for (const row of db.prepare('SELECT DISTINCT ' + key + ' AS p FROM credential').all()) if (row.p) found.add(String(row.p));
    } finally { db.close(); }
  }
  const auth = path.join(store, 'auth.json');
  if (fs.existsSync(auth)) for (const p of Object.keys(JSON.parse(fs.readFileSync(auth, 'utf8').replace(/^﻿/, '')))) found.add(p);
  return [...found];
}
function vault(dir, action, input) {
  try {
    return execFileSync(account.helper(dir), ['agy-' + action], { input, stdio: ['pipe','pipe','pipe'],
      cwd: dir, env: account.boxEnv(), windowsHide: true, timeout: 15000, maxBuffer: LIMIT });
  } catch { throw Error('反重力登录信息交接失败'); }
}
// 由低权限账户读回，目录联接或文件链接也不能借节点身份读取本人的文件。
async function readBack(dir, file) {
  const r = await account.asRunner(dir, process.execPath, ['-e',
    "const f=require('node:fs'),p=process.argv[1],s=f.statSync(p);if(!s.isFile()||s.size>1048576)process.exit(2);f.writeFileSync(1,f.readFileSync(p))", file]);
  if (r.code) throw Error('临时登录文件读取失败');
  return r.stdout;
}
// 读新账户凭据库里的反重力条目：助手在本人状态目录里新账户执行不了，每次复制一份到当单目录再跑。
// 只在新账户进程都已结束（作业已关）后调用，复制件不会被执行者改动。
async function readRunnerVault(dir, jobDir) {
  const tool = path.join(jobDir, 'tool');
  fs.rmSync(tool, { recursive: true, force: true });
  fs.mkdirSync(tool, { mode: 0o700 });
  try {
    const exe = path.join(tool, 'vpsc-box.exe');
    fs.copyFileSync(account.helper(dir), exe);
    await account.grant(tool);
    const r = await account.asRunner(dir, exe, ['agy-read']);
    if (r.code === 3) return null;
    if (r.code || !r.stdout.length) throw Error('读新账户凭据库失败');
    return r.stdout;
  } finally { fs.rmSync(tool, { recursive: true, force: true, maxRetries: 3 }); }
}
function blobText(blob) {
  const encoding = blob[1] === 0 || blob.readUInt16LE(0) === 0xfeff ? 'utf16le' : 'utf8';
  return { encoding, text: blob.toString(encoding) };
}
function tokens(bytes, set, agy = false) {
  if (agy) { set.add(bytes.toString('base64')); set.add(bytes.toString('utf8')); }
  const visit = (obj, field) => {
    if (credentialValue(field, obj)) set.add(obj);
    if (obj && typeof obj === 'object') for (const [k, v] of Object.entries(obj)) visit(v, k);
  };
  visit(JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, '')), '');
}
function secretFilter(secrets) {
  return value => {
    for (const secret of secrets) {
      if (value.includes(secret)) return true;
      if (Buffer.isBuffer(value) && value.includes(Buffer.from(secret, 'utf16le'))) return true;
      if (typeof value === 'string' && value.includes(JSON.stringify(secret).slice(1, -1))) return true;
    }
    return false;
  };
}
function accountFile(spec, owner = os.homedir(), host = platform) {
  const dir = require('../../remote/node-proto.js').accountHome(owner, spec.executor, spec.accountSlot);
  if (capsOf(spec.executor).accounts.homeEnv === 'profile-dir') {
    if (fs.existsSync(host.agyMarker(dir))) throw Error(host.agyUnsupported);
    return host.agyFile(owner, spec.accountSlot);
  }
  if (!fs.lstatSync(dir).isDirectory())
    throw Error('账号目录不能是链接');
  return path.join(dir, capsOf(spec.executor).credentialFiles[0]);
}
// 只从节点本人目录枚举正常目录和可读取的实际登录，线路失败后才读取。
function codexSlots(owner) {
  const dirs = fs.readdirSync(owner, { withFileTypes: true });
  const slots = [];
  for (const d of dirs) {
    const m = /^\.codex(?:-([A-Za-z0-9_-]{1,40}))?$/.exec(d.name);
    if (!m || !d.isDirectory()) continue;
    const slot = m[1] || 'default';
    if (!require('../../remote/node-proto.js').safeSlot(slot)) continue;
    try {
      const file = accountFile({ executor: 'codex', accountSlot: slot }, owner);
      const fd = platform.openNoFollow(file, fs.constants.O_RDONLY);
      try {
        const data = JSON.parse(fs.readFileSync(fd, 'utf8'));
        if (data.tokens?.access_token || data.OPENAI_API_KEY) slots.push(slot);
      } finally { fs.closeSync(fd); }
    } catch { /* 未登录或不可读。 */ }
  }
  return slots.sort();
}
// 本人默认登录可以来自文件、环境或系统凭据库。只读取本机已有材料作输出比对。
function ownerLogin(spec, dir, owner) {
  const secrets = new Set(Object.entries(process.env).filter(([k, v]) => /(?:API_KEY|AUTH_TOKEN|ACCESS_TOKEN)$/i.test(k) && v).map(([, v]) => v));
  const files = {
    codex: path.join(process.env.CODEX_HOME || path.join(owner, '.codex'), 'auth.json'),
    claude: path.join(dir, 'claude-node', '.credentials.json'),
    agy: path.join(owner, '.gemini/antigravity-cli/antigravity-oauth-token'),
    opencode: path.join(storeDir(owner), 'auth.json'),
  };
  function refresh() {
    try {
      if (fs.existsSync(files[spec.executor])) tokens(fs.readFileSync(files[spec.executor]), secrets);
      if (capsOf(spec.executor).providerCredentials && fs.existsSync(path.join(storeDir(owner), 'opencode.db'))) {
        for (const id of opencodeProviders(owner)) {
          const entry = opencodeEntry(owner, id);
          if (entry) tokens(Buffer.from(JSON.stringify(entry)), secrets);
        }
      }
    } catch { throw Error('本机拒绝：无法核对执行者的登录信息'); }
  }
  refresh();
  return { refresh, sensitive: secretFilter(secrets) };
}
// 本人身份直接使用所选账号；只保留内存中的比对值，刷新后的凭据也要核对。
function profileLogin(spec, owner = os.homedir(), host = platform) {
  const secrets = new Set();
  function refresh() {
    const file = accountFile(spec, owner, host);
    const fd = host.openNoFollow(file, fs.constants.O_RDONLY);
    try { tokens(fs.readFileSync(fd), secrets, capsOf(spec.executor).accounts.homeEnv === 'profile-dir'); }
    catch { throw Error('登录文件无效'); }
    finally { fs.closeSync(fd); }
  }
  refresh();
  return { refresh, sensitive: secretFilter(secrets) };
}
// 本人身份跑 Claude：每单一个临时配置目录，只放所选号的登录文件，跑完把刷新过的登录写回账号目录。
// 不能直接拿账号目录当 CLAUDE_CONFIG_DIR：执行参数带 --setting-sources user，会把本人 settings.json
// 里的放行规则和钩子带进无人值守的单（12-05 第 2 批终审）。做法和低权限账户的 prepare 一致。
function profileClaude(spec, home, owner = os.homedir()) {
  const source = accountFile(spec, owner), file = path.join(home, '.credentials.json'), secrets = new Set();
  const fetch = () => {
    const fd = platform.openNoFollow(source, fs.constants.O_RDONLY);
    try { return fs.readFileSync(fd); } finally { fs.closeSync(fd); }
  };
  const original = fetch();
  tokens(original, secrets);
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, original, { flag: 'wx', mode: 0o600 });
  async function refresh(write) {
    try {
      const current = fs.readFileSync(file);
      if (current.equals(original)) return;
      tokens(current, secrets);
      // 本人或另一单刚刷新过账号目录时，保留已有更新。
      if (write && fetch().equals(original)) platform.privateWrite(source, current.toString('utf8'));
    } catch { throw Error('本机拒绝：无法核对或写回当单登录信息'); }
  }
  return { vars: { CLAUDE_CONFIG_DIR: home }, refresh, sensitive: secretFilter(secrets) };
}
function prepare(dir, spec, home, custom = {}) {
  const { owner = os.homedir(), codex = process.env.CODEX_HOME || path.join(owner, '.codex'),
    credential = (op, input) => vault(dir, op, input), runnerVault = readRunnerVault, clear = d => account.clearVault(d) } = custom;
  let { read = file => readBack(dir, file) } = custom;
  const id = spec.executor, vars = { HOME: home, USERPROFILE: home }, secrets = new Set();
  let file, source, original, fetch, store, authFd;
  try {
    switch (id) {
      case 'codex':
        vars.CODEX_HOME = path.join(home, 'codex');
        file = path.join(vars.CODEX_HOME, 'auth.json');
        source = path.join(codex, 'auth.json');
        break;
      case 'claude':
        vars.CLAUDE_CONFIG_DIR = path.join(home, 'claude');
        file = path.join(vars.CLAUDE_CONFIG_DIR, '.credentials.json');
        source = path.join(dir, 'claude-node', '.credentials.json');
        break;
      case 'agy': {
        Object.assign(vars, require('../../remote/platform/account-cli.js').AGY_NO_UPDATE);
        file = path.join(home, '.gemini/antigravity-cli/antigravity-oauth-token');
        // Generic blob 是不透明字节，有的凭据库客户端以 UTF-16LE 保存 JSON。
        const blob = credential('read');
        const { encoding, text: decoded } = blobText(blob);
        const prefix = decoded.startsWith('\ufeff') ? '\ufeff' : '';
        const suffix = /\0*$/.exec(decoded)[0];
        const unpack = data => Buffer.from(data.toString(encoding).replace(/^\ufeff|\0+$/g, ''));
        original = unpack(blob);
        fetch = () => unpack(credential('read'));
        store = data => credential('write', Buffer.from(prefix + data.toString() + suffix, encoding));
        if (!custom.read) {
          // \u5237\u65b0\u8fc7\u7684\u4ee4\u724c\u5728\u65b0\u8d26\u6237\u51ed\u636e\u5e93\u91cc\uff1b\u6ca1\u6709\u6761\u76ee\u624d\u8bf4\u660e\u6ca1\u5237\u65b0\uff0c\u8bfb\u4ee4\u724c\u6587\u4ef6\u3002
          read = async f => {
            const vaulted = await runnerVault(dir, path.dirname(home));
            return vaulted ? Buffer.from(blobText(vaulted).text.replace(/^\ufeff|\0+$/g, '')) : readBack(dir, f);
          };
        }
        break;
      }
      case 'opencode': {
        file = path.join(home, '.local/share/opencode/auth.json');
        const provider = /^([\w.-]+)\//.exec(spec.model)?.[1];
        const entries = {};
        for (const p of spec.gateway ? [] : provider ? [provider] : opencodeProviders(owner)) {
          const entry = opencodeEntry(owner, p);
          if (entry) entries[p] = entry;
        }
        original = Buffer.from(JSON.stringify(entries));
        break;
      }
      default: throw Error('未知执行者');
    }
    if (source) {
      if (spec.accountSlot) source = accountFile(spec, owner);
      fetch = () => {
        if (!spec.accountSlot) return fs.readFileSync(source);
        const fd = platform.openNoFollow(source, fs.constants.O_RDONLY);
        try { return fs.readFileSync(fd); } finally { fs.closeSync(fd); }
      };
      store = bytes => platform.privateWrite(source, bytes.toString('utf8'));
    }
    original ||= fetch();
    tokens(original, secrets);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, original, { flag: 'wx', mode: 0o600 });
    // 在放行临时目录之前固定已创建的文件。换 provider 时只写这个打开的临时文件，
    // 避免以节点身份跟随执行者在目录里新建的链接。OpenCode 的会话库留在原家目录。
    if (capsOf(id).providerCredentials && spec.switching && !spec.gateway) authFd = fs.openSync(file, 'r+');
  } catch { throw Error('本机拒绝：无法准备当单执行者的登录信息'); }
  async function refresh(write) {
    try {
      const current = await read(file);
      if (current.equals(original)) return;
      tokens(current, secrets);
      // 同一提供商的另一单或本人刚刚刷新过时，保留已有更新。
      if (write && store && fetch().equals(original)) store(current);
    } catch { throw Error('本机拒绝：无法核对或写回当单登录信息'); }
  }
  const sensitive = secretFilter(secrets);
  // 开跑前、收尾时都清新账户凭据库（任何执行者的单都清，节点中途崩溃留下的条目也能被下一单清掉）。
  const start = () => clear(dir);
  function provider(model) {
    if (authFd === undefined) throw Error('本机拒绝：本单无法切换模型凭据');
    try {
      const stat = fs.fstatSync(authFd), current = fs.lstatSync(file);
      if (!current.isFile() || current.ino !== stat.ino || current.dev !== stat.dev || stat.nlink !== 1) throw Error();
      const name = /^([\w.-]+)\//.exec(model)?.[1];
      const entry = opencodeEntry(owner, name);
      const bytes = Buffer.from(JSON.stringify(entry ? { [name]: entry } : {}));
      tokens(bytes, secrets);
      fs.ftruncateSync(authFd, 0);
      let pos = 0;
      while (pos < bytes.length) pos += fs.writeSync(authFd, bytes, pos, bytes.length - pos, pos);
      original = bytes;
    } catch { throw Error('本机拒绝：无法准备备用模型的登录信息'); }
  }
  const finish = async () => {
    if (authFd !== undefined) { fs.closeSync(authFd); authFd = undefined; }
    await clear(dir);
  };
  return { vars, refresh, sensitive, start, finish, provider };
}
module.exports = { ownerLogin, codexSlots, profileLogin, profileClaude, prepare, opencodeEntry, opencodeProviders };
