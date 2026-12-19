#!/usr/bin/env node
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { pipeline } = require('stream/promises');
const { execFileSync, spawnSync } = require('child_process');
const { parseArgs } = require('util');
const { privateTempDir } = require('../local/caller-auth.js');
const B = require('../remote/backup.js');

async function decrypt(archive, keyFile, passphrase, target) {
  const priv = crypto.createPrivateKey({ key: fs.readFileSync(keyFile), passphrase });
  const fd = await fs.promises.open(archive, 'r');
  const tmp = B.part(path.dirname(target));
  try {
    const size = (await fd.stat()).size, header = Buffer.alloc(B.HEADER), tag = Buffer.alloc(16);
    if (size <= header.length + tag.length || (await fd.read(header, 0, header.length, 0)).bytesRead !== header.length ||
        !header.subarray(0, B.MAGIC.length).equals(B.MAGIC) || header[B.MAGIC.length] !== B.VERSION) throw Error('无效的备份格式或版本');
    const i = B.MAGIC.length + 1, fp = header.subarray(i, i+32);
    if (!fp.equals(B.digest(B.der(crypto.createPublicKey(priv))))) throw Error('私钥与备份公钥指纹不匹配');
    const pub = B.publicKey(header.subarray(i+32, -12));
    const aes = crypto.createDecipheriv('aes-256-gcm', B.secret(priv, pub, fp), header.subarray(-12));
    if ((await fd.read(tag, 0, 16, size-16)).bytesRead !== 16) throw Error('备份被截断');
    aes.setAAD(header);
    aes.setAuthTag(tag);
    await pipeline(fd.createReadStream({ start: header.length, end: size-17, autoClose: false }), aes,
      fs.createWriteStream(tmp, { flags: 'wx', mode: 0o600 }));
    fs.renameSync(tmp, target);
  } finally { await fd.close(); fs.rmSync(tmp, { force: true }); }
}
// raw 模式在 Windows 控制台和 Unix TTY 均关闭系统回显。管道没有终端时直接退出。
function password(input = process.stdin, output = process.stderr) {
  if (!input.isTTY || !input.setRawMode) throw Error('无法关闭口令回显，请在交互终端（PowerShell 或 Linux 终端）运行');
  const raw = !!input.isRaw;
  try { input.setRawMode(true); } catch { throw Error('终端无法关闭回显，请换用交互终端后重试'); }
  output.write('备份口令（不回显）：');
  return new Promise((resolve, reject) => {
    let value = '';
    const finish = (error) => {
      input.off('data', read); input.off('end', end); input.off('error', finish);
      input.setRawMode(raw); input.pause(); output.write('\n');
      if (error) reject(error); else resolve(value);
    };
    const end = () => finish(Error('口令输入已中断'));
    function read(data) {
      for (const c of data) {
        if (c === '\r' || c === '\n') return finish();
        if (c === '\x03' || c === '\x04') return end();
        if (c === '\b' || c === '\x7f') value = Array.from(value).slice(0,-1).join('');
        else value += c;
      }
    }
    input.setEncoding('utf8'); input.on('data', read); input.once('end', end); input.once('error', finish);
    input.resume();
  });
}
function entries(dir, prefix = '') {
  return fs.readdirSync(path.join(dir, prefix), { withFileTypes: true }).flatMap(e => {
    const rel = path.posix.join(prefix, e.name);
    if (e.isDirectory() && (B.allowed(rel) || B.ancestor(rel))) return [rel, ...entries(dir, rel)];
    if (!e.isFile() || !B.allowed(rel)) throw Error('包中有清单外的文件或链接：' + rel);
    return [rel];
  });
}
function sqliteHeader(file) {
  const header = Buffer.alloc(16), fd = fs.openSync(file, 'r');
  try { fs.readSync(fd, header); } finally { fs.closeSync(fd); }
  return header.equals(Buffer.from('SQLite format 3\0'));
}
function database(file) {
  let sqlite;
  try { sqlite = require('node:sqlite'); } catch (e) { if (e.code !== 'ERR_UNKNOWN_BUILTIN_MODULE') throw e; }
  const query = 'PRAGMA quick_check';
  if (sqlite) {
    const db = new sqlite.DatabaseSync(file, { readOnly: true });
    try {
      if (!db.prepare(query).all().every(row => row.quick_check === 'ok')) throw Error('数据库完整性检查失败');
    } finally { db.close(); }
    return 'node:sqlite 完整性检查通过';
  }
  const r = spawnSync('sqlite3', ['-readonly', file, query], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (!r.error || r.error.code !== 'ENOENT') {
    if (r.status !== 0 || r.stdout.trim() !== 'ok') throw Error('sqlite3 完整性检查失败');
    return 'sqlite3 完整性检查通过';
  }
  if (!sqliteHeader(file)) throw Error('SQLite 文件头错误');
  return '仅核对 SQLite 文件头';
}
function deviceID(dir) {
  const cert = new crypto.X509Certificate(fs.readFileSync(path.join(dir, 'cert.pem')));
  if (!cert.checkPrivateKey(crypto.createPrivateKey(fs.readFileSync(path.join(dir, 'key.pem'))))) throw Error('证书与设备私钥不匹配');
  const bits = [...B.digest(cert.raw)].map(b => b.toString(2).padStart(8, '0')).join('') + '0000';
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const base32 = bits.match(/.{5}/g).map(n => alphabet[parseInt(n, 2)]).join('');
  const checked = base32.match(/.{13}/g).map(group => {
    let sum = 0;
    for (let i = 0; i < group.length; i++) {
      const digit = alphabet.indexOf(group[i]) * (1 + i % 2);
      sum += (digit >> 5) + digit % 32;
    }
    return group + alphabet[(32 - sum % 32) % 32];
  }).join('');
  const id = checked.match(/.{7}/g).join('-'), xml = fs.readFileSync(path.join(dir, 'config.xml'), 'utf8');
  if ([...xml.matchAll(/<device\s+[^>]*?\bid="([A-Z2-7-]+)"/g)].some(m => m[1] === id)) return id;
  throw Error('证书对应的设备 ID 不在 config.xml 中');
}
function verify(dir, files, repo) {
  const conf = path.join(dir, '.config/vpsc'), flow = path.join(conf, 'flow');
  let jobs = [], ok = true, patchesChecked = true;
  function check(label, fn) {
    try { console.log(label + '：' + fn()); } catch (e) { ok = false; console.error(label + '：未通过（' + (e.code || '内容不符') + '）'); }
  }
  check('工作流任务数', () => {
    if (!files.includes('.config/vpsc/flow/jobs.json')) return '包中无任务记录';
    const data = JSON.parse(fs.readFileSync(path.join(flow, 'jobs.json')));
    if (!Array.isArray(data)) throw Error();
    jobs = data; return jobs.length;
  });
  const patches = files.filter(f => /^\.config\/vpsc\/flow\/[^/]+\.patch$/.test(f));
  console.log('待核对补丁：' + patches.length);
  for (const p of patches) {
    const cwd = repo || jobs.find(j => j.id === path.basename(p, '.patch'))?.cwd;
    if (!cwd || !fs.existsSync(cwd)) { patchesChecked = false; console.log(path.basename(p) + '：待核对，用 --repo 指定基线'); continue; }
    try {
      execFileSync('git', ['-c', 'core.fsmonitor=false', 'apply', '--check', '--', path.join(dir, p)], { cwd, stdio: 'ignore' });
      console.log(path.basename(p) + '：git apply --check 通过');
    } catch { patchesChecked = false; console.error(path.basename(p) + '：git apply --check 未通过，请核对项目基线'); }
  }
  check('Syncthing 设备 ID', () => files.includes('.config/vpsc/syncthing') ? deviceID(path.join(conf, 'syncthing')) : '包中无同步配置');
  check('工作台配置', () => {
    if (!files.includes('.config/vpsc/workbench.json')) return '包中无 workbench.json';
    const cfg = JSON.parse(fs.readFileSync(path.join(conf, 'workbench.json')));
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) throw Error();
    return 'workbench.json 可读';
  });
  const dbs = files.filter(f => f.startsWith('.local/share/freellmapi/') && fs.statSync(path.join(dir, f)).isFile() &&
    (/\.(?:db|sqlite3?)$/i.test(f) || sqliteHeader(path.join(dir, f))));
  if (!dbs.length) console.log('FreeLLMAPI：没有找到数据库文件');
  for (const db of dbs) check(db, () => database(path.join(dir, db)));
  return { ok, patchesChecked };
}
const RESTORE_UNITS = ['vpsc-*.timer', 'vpsc-agent.service', 'vpsc-gateway.service', 'vpsc-sync.service', 'vpsc-cloudcli.service', 'freellmapi.service'];
function checkApplyConflicts(dir, files, home) {
  const conflicts = [];
  for (const rel of files) {
    const src = path.join(dir, rel), dest = path.join(home, rel);
    const st = fs.lstatSync(src);
    const parts = rel.split('/');
    let parentConflict = false;
    for (let i = 1; i < parts.length; i++) {
      const anc = path.join(home, ...parts.slice(0, i));
      const ast = fs.lstatSync(anc, { throwIfNoEntry: false });
      if (ast && !ast.isDirectory()) {
        conflicts.push('目标父路径存在链接或文件：' + parts.slice(0, i).join('/'));
        parentConflict = true;
        break;
      }
    }
    if (parentConflict) continue;
    const old = fs.lstatSync(dest, { throwIfNoEntry: false });
    if (st.isDirectory()) {
      if (old && !old.isDirectory()) conflicts.push('目标目录存在链接或文件：' + rel);
    } else if (old && (old.isDirectory() || old.isSymbolicLink())) {
      conflicts.push('目标文件位置存在目录或链接：' + rel);
    }
  }
  if (conflicts.length) throw Error(conflicts[0] + (conflicts.length > 1 ? `（共 ${conflicts.length} 处冲突）` : ''));
}
function apply(dir, files, home) {
  if (process.platform !== 'linux') throw Error('--apply 需在 VPS Linux 上运行');
  checkApplyConflicts(dir, files, home);
  const ctl = (...args) => execFileSync('systemctl', ['--user', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const units = ctl('list-units', '--state=active,activating,reloading', '--no-legend', '--plain', ...RESTORE_UNITS)
    .trim().split('\n').filter(Boolean).map(l => l.trim().split(/\s+/)[0]);
  if (units.length) { console.log('写回前停止 ' + units.join(' ')); ctl('stop', ...units); }
  for (const rel of files) {
    const src = path.join(dir, rel), dest = path.join(home, rel), st = fs.statSync(src);
    const old = fs.lstatSync(dest, { throwIfNoEntry: false });
    if (st.isDirectory()) {
      // 写入前已整批核对；这里留着防预检后目标被换掉
      if (old && !old.isDirectory()) throw Error('目标目录存在链接或文件：' + rel);
      if (!old) fs.mkdirSync(dest, { mode: 0o700 });
    } else {
      const tmp = B.part(path.dirname(dest));
      try {
        fs.copyFileSync(src, tmp, fs.constants.COPYFILE_EXCL);
        fs.chmodSync(tmp, st.mode & 0o700);
        fs.renameSync(tmp, dest);
      } finally { fs.rmSync(tmp, { force: true }); }
    }
  }
  ctl('daemon-reload');
  console.log('请核对后逐个执行 systemctl --user start <单元>：' + units.join(' '));
}
async function main(args, readPass = password) {
  const { values: v, positionals } = parseArgs({ args, allowPositionals: true, options: {
    list: { type: 'boolean' }, to: { type: 'string' }, apply: { type: 'boolean' }, key: { type: 'string' }, repo: { type: 'string' },
  } });
  if (positionals.length !== 1 || [v.list, v.to, v.apply].filter(Boolean).length > 1) throw Error('用法：node tools/restore.js [--list | --to 空目录 | --apply] [--key PEM] [--repo 项目基线] 备份包');
  const archive = path.resolve(positionals[0]);
  if (v.apply && fs.lstatSync(archive).isDirectory()) {
    const files = entries(archive);
    if (!files.includes('.config/vpsc/backup.pub')) throw Error('缺少备份公钥，请核对暂存目录');
    const report = verify(archive, files, v.repo);
    if (!report.ok) throw Error('暂存目录核对未通过');
    if (!report.patchesChecked) process.exitCode = 2;
    apply(archive, files, os.homedir());
    return;
  }
  const stage = privateTempDir(path.join(os.tmpdir(), 'vpsc-restore-'));
  let dest = v.to && path.resolve(v.to);
  try {
    if (dest && fs.existsSync(dest) && (!fs.lstatSync(dest).isDirectory() || fs.readdirSync(dest).length)) throw Error('--to 需要空目录');
    const tar = path.join(stage, 'verified.tar');
    await decrypt(archive, v.key || path.join(path.dirname(archive), 'backup-key.pem'), await readPass(), tar);
    if (v.list) { execFileSync('tar', ['-tf', tar], { stdio: 'inherit' }); return; }
    dest ||= v.apply ? path.join(stage, 'home') : privateTempDir(path.join(os.tmpdir(), 'vpsc-home-'));
    fs.mkdirSync(dest, { recursive: true, mode: 0o700 });
    execFileSync('tar', ['-kxf', tar, '--no-same-owner', '--no-same-permissions', '-C', dest], { stdio: 'inherit' });
    const files = entries(dest);
    console.log('暂存目录：' + dest);
    const report = verify(dest, files, v.repo);
    if (v.apply) {
      if (!report.ok) throw Error('恢复核对未通过，写回已中止');
      apply(dest, files, os.homedir());
    }
    if (!report.ok || !report.patchesChecked) process.exitCode = 2;
  } finally { fs.rmSync(stage, { recursive: true, force: true }); }
}
if (require.main === module) main(process.argv.slice(2)).catch(e => { console.error(e.message); process.exitCode = 1; });
module.exports = { main, decrypt, verify, database, deviceID, password, apply, checkApplyConflicts, RESTORE_UNITS };
