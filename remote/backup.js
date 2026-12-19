'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { pipeline } = require('stream/promises');
const { Readable, Transform } = require('stream');
const { once } = require('events');

const TREES = ['.config/vpsc', '.cloudcli', '.local/share/freellmapi'];
const FILES = ['.config/freellmapi/env', '.config/opencode/opencode.jsonc', '.config/opencode/freellm.key',
  ...['work/vps-sec', 'work/vps-console', 'vps-console-repo'].map(repo => repo + '/docs/ledger/open.md')];
const HANDOFF = /^(?:work(?:\/[^/]+)?|vps-console-repo)\/\.agents\/handoff\.md$/;
const HANDOFF_DIR = /^(?:work(?:\/[^/]+)?|vps-console-repo)(?:\/\.agents)?$/;
const UNITS = '.config/systemd/user';
const UNIT = /^(?:vpsc-[\w@.-]+|freellmapi)\.(?:service|timer|socket|path|target|mount)$/;
// tools-operations：插件操作记录和停用备份，里面有 MCP 配置原段（含 env 密钥明文）；各家 CLI 配置本来就不进备份，这个也不进
// 闭环数据、本机盐和根因库原文不随自动备份离开派单机。
const SKIP = /(?:^|\/)(?:auth\.json|\.claude[^/]*|\.codex[^/]*|\.cursor|\.grok|[^/]*\.sock|[^/]*\.preview|\.git-[^/]*|\.merge-[^/]*|\.undo-[^/]*)(?:\/|$)|^\.config\/vpsc\/(?:(?:backup|loopdata|flow\/rootcause|tools-operations)(?:\/|$)|syncthing\/index-[^/]*(?:\/|$))/;
const MAGIC = Buffer.from('VPSCBK');
const VERSION = 1, HEADER = MAGIC.length + 1 + 32 + 44 + 12;
const NAME = /^vpsc-1-(\d{13})-([a-f0-9]{64})\.bak$/;
const partPattern = /^\.vpsc-(\d+)-[a-f0-9-]{36}\.part$/;
const digest = data => crypto.createHash('sha256').update(data).digest();
const der = key => key.export({ format: 'der', type: 'spki' });
function publicKey(bytes) {
  const key = crypto.createPublicKey({ key: bytes, type: 'spki', format: 'der' });
  if (key.asymmetricKeyType !== 'x25519' || !der(key).equals(bytes)) throw Error('需要 X25519 公钥');
  return key;
}
function secret(priv, pub, fingerprint) {
  return crypto.hkdfSync('sha256', crypto.diffieHellman({ privateKey: priv, publicKey: pub }), fingerprint, 'vpsc-backup-v1', 32);
}
function allowed(p) {
  if (/^\.config\/vpsc\/mail-signal(?:-state)?\.json(?:\.\d+\.\d+\.tmp)?$/.test(p)) return false;
  return !SKIP.test(p) && (TREES.some(root => p === root || p.startsWith(root + '/')) || FILES.includes(p) || HANDOFF.test(p) ||
    path.posix.dirname(p) === UNITS && UNIT.test(path.posix.basename(p)));
}
function ancestor(p) {
  return !SKIP.test(p) && (HANDOFF_DIR.test(p) || [...TREES, ...FILES, UNITS + '/'].some(root => root.startsWith(p + '/')));
}
async function manifest(home, only) {
  const files = [];
  let size = 0;
  const databaseState = [];
  async function visit(rel) {
    if (only && rel !== only && !only.startsWith(rel + '/') && !rel.startsWith(only + '/')) return;
    if (!allowed(rel) && !ancestor(rel)) return;
    const f = path.join(home, rel), st = await fs.promises.lstat(f);
    if (st.isDirectory()) {
      if (allowed(rel)) { files.push(rel); size += 512; }
      for (const name of await fs.promises.readdir(f)) await visit(rel + '/' + name);
    } else if (st.isFile() && allowed(rel)) {
      files.push(rel); size += 512 * (1 + Math.ceil(st.size / 512));
      if (rel.startsWith('.local/share/freellmapi/')) databaseState.push([rel, st.ino, st.size, st.ctimeMs]);
    }
  }
  for (const name of await fs.promises.readdir(home)) await visit(name);
  return { files, size, databaseState: JSON.stringify(databaseState) };
}
function part(dir) { return path.join(dir, '.vpsc-' + process.pid + '-' + crypto.randomUUID() + '.part'); }
function clean(dir) {
  if (!directory(dir)) return;
  for (const n of fs.readdirSync(dir)) {
    const m = partPattern.exec(n);
    if (!m) continue;
    if (Number(m[1]) !== process.pid) {
      try { process.kill(Number(m[1]), 0); continue; } catch (e) { if (e.code !== 'ESRCH') continue; }
    }
    fs.rmSync(path.join(dir, n), { force: true });
  }
}
function directory(dir) {
  const st = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (st && !st.isDirectory()) throw Error('备份路径应为普通目录：' + dir);
  return !!st;
}
function names(dir) {
  if (!directory(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).filter(e => e.isFile() && NAME.test(e.name)).map(e => e.name).sort().reverse();
}
function retain(dir, count) { for (const n of names(dir).slice(count)) fs.unlinkSync(path.join(dir, n)); }
// 用硬链接独占发布新密钥，磁盘写满、崩溃或两个窗口同时初始化都不会覆盖原有密钥。
function createKey(file, data) {
  const tmp = part(path.dirname(file)), fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    try { fs.writeFileSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); } // guard:ok 新建临时密钥完整后才发布
    try { fs.linkSync(tmp, file); } catch (e) { if (e.code !== 'EEXIST') throw e; }
  } finally { fs.unlinkSync(tmp); }
}
function installKey(conf, b) {
  const bytes = Buffer.from(b.publicKey, 'base64'), file = path.join(conf, 'backup.pub');
  publicKey(bytes);
  if (b.id !== 'backup.pub' || b.sha256 !== digest(bytes).toString('hex')) throw Error('公钥指纹不符');
  createKey(file, bytes);
  if (!fs.readFileSync(file).equals(bytes)) throw Error('VPS 已有另一把备份公钥，请使用原私钥');
  return { ok: true };
}
async function saveStream(dir, input, finalName) {
  const tmp = part(dir), hash = crypto.createHash('sha256');
  const out = fs.createWriteStream(tmp, { flags: 'wx', mode: 0o600 });
  try {
    const tap = new Transform({ transform(chunk, enc, cb) { hash.update(chunk); cb(null, chunk); } });
    await pipeline(input, tap, out);
    const fd = fs.openSync(tmp, 'r+');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    const name = await finalName(hash.digest('hex'));
    fs.renameSync(tmp, path.join(dir, name));
    return name;
  } finally {
    // 输入一开头就断流时 pipeline 先失败，写入流的异步 open 还没完成：等它关掉再删，不然删完又被建出来留下 .part（CI 偶发）
    if (!out.closed) await new Promise((resolve) => out.once('close', resolve));
    fs.rmSync(tmp, { force: true });
  }
}
async function* encrypted(home, files, bytes) {
  const { privateKey, publicKey: eph } = crypto.generateKeyPairSync('x25519');
  const fp = digest(bytes), nonce = crypto.randomBytes(12);
  const header = Buffer.concat([MAGIC, Buffer.from([VERSION]), fp, der(eph), nonce]);
  const aes = crypto.createCipheriv('aes-256-gcm', secret(privateKey, publicKey(bytes), fp), nonce);
  aes.setAAD(header);
  yield header;
  // 打包的是正在用的目录：events.jsonl 一直在追加、补丁会被删。不加这几项 GNU tar 遇到「读的时候变了」退出码是 1、
  // 「列清单后被删了」是 2，每周备份就会一直失败（11-28 终审在 VPS 上实测 tar 1.35）。
  // 但权限不足 / I/O 读失败不能静默跳过：强制 LC_ALL=C 解析 stderr，出现非 ENOENT 的读失败则判为部分失败并列出文件。
  const tar = spawn('tar', ['-cf', '-', '--no-recursion', '--hard-dereference', '--ignore-failed-read', '--warning=no-file-changed', '--warning=no-file-removed', '--null', '-T', '-'], { windowsHide: true, cwd: home, env: { ...process.env, LC_ALL: 'C' } });
  let stderr = '';
  let stderrLineBuf = '';
  const readFailed = [];
  const parseStderrLine = (line) => {
    const m = /^tar:\s+(.+?):\s+(?:Warning:\s+)?(?:Cannot open|Cannot read|Read error|File shrank|Cannot stat)(?::\s*(.*))?$/i.exec(line.trim());
    if (!m) return;
    const reason = (m[2] || '').trim();
    if (/No such file or directory/i.test(reason)) return;
    if (!readFailed.includes(m[1]) && readFailed.length < 50) readFailed.push(m[1]);
  };
  tar.stderr.on('data', b => {
    const chunk = b.toString('utf8');
    stderr = (stderr + chunk).slice(-2048);
    stderrLineBuf += chunk;
    let nl;
    while ((nl = stderrLineBuf.indexOf('\n')) >= 0) {
      parseStderrLine(stderrLineBuf.slice(0, nl));
      stderrLineBuf = stderrLineBuf.slice(nl + 1);
    }
  });
  const closed = once(tar, 'close');
  closed.catch(() => { /* close 异常由 await closed 统一处理 */ });
  // tar 中途退出时写清单会 EPIPE：先看 tar 自己的退出码和报错，别让 EPIPE 盖掉真正的原因
  const fed = pipeline(Readable.from(files.map(n => n + '\0')), tar.stdin).then(() => null, (e) => e);
  try {
    for await (const chunk of tar.stdout) yield aes.update(chunk);
    const [code] = await closed;
    if (stderrLineBuf) parseStderrLine(stderrLineBuf);
    if (code !== 0) throw Error('tar 失败：' + (stderr.trim() || '退出码 ' + code));
    if (readFailed.length) throw Error('备份部分失败，以下文件读取失败：' + readFailed.join(', '));
    const feedErr = await fed;
    if (feedErr) throw feedErr;
    yield aes.final();
    yield aes.getAuthTag();
  } finally { tar.kill(); }
}
function service(home, conf, beat) {
  const dir = path.join(conf, 'backup'), pub = path.join(conf, 'backup.pub');
  try { clean(dir); clean(conf); } catch (e) { beat('backup', false, '清理半包失败：' + e.message); }
  const list = () => names(dir).map(name => ({ name, sha256: NAME.exec(name)[2] }));
  function file(name) {
    if (typeof name !== 'string' || !names(dir).includes(name)) throw Error('没有这份备份');
    return path.join(dir, name);
  }
  let running;
  async function run(available) {
    const keyStat = fs.lstatSync(pub, { throwIfNoEntry: false });
    if (!keyStat) throw Error('请先在本机设置备份口令');
    if (!keyStat.isFile() || keyStat.size !== 44) throw Error('备份公钥格式错误');
    const bytes = fs.readFileSync(pub);
    const { files, size, databaseState } = await manifest(home);
    if (!directory(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (available(dir) < 2 * size + 1024 ** 3) throw Error('空间不足，需要预计大小的两倍再加 1 GiB');
    const at = Date.now();
    const name = await saveStream(dir, encrypted(home, files, bytes), async hash => {
      if ((await manifest(home, '.local/share/freellmapi')).databaseState !== databaseState) throw Error('FreeLLMAPI 文件在打包期间有改动，请重试');
      return 'vpsc-1-' + at + '-' + hash + '.bak';
    });
    retain(dir, 3);
    beat('backup', true, name);
    return { name };
  }
  function pack(available = d => { const s = fs.statfsSync(d); return s.bavail * s.bsize; }) {
    if (!running) running = run(available).catch(e => { beat('backup', false, e.message); throw e; }).finally(() => { running = null; });
    return running;
  }
  return { pack, list, file, since: () => fs.statSync(pub, { throwIfNoEntry: false })?.mtimeMs };
}
module.exports = { allowed, ancestor, service, installKey, createKey, digest, der, secret, publicKey, MAGIC, VERSION, HEADER, NAME, part, clean, names, retain, saveStream };
