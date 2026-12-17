'use strict';
// 发行版只信任本机窗口里核对过的公钥。登录、隧道和单独打开的 SSH 共用这份配置。
const fs = require('fs');
const path = require('path');
const net = require('net');
const crypto = require('crypto');
const { execFile } = require('child_process');

function endpoint(input, value) {
  let host = String(input || '').trim().toLowerCase().replace(/^ssh:\/\//, '').replace(/\/.*$/, '');
  if (/^\[.*\]$/.test(host)) host = host.slice(1, -1);
  if (net.isIPv6(host) && !host.includes('%')) host = new URL('http://[' + host + ']').hostname.slice(1, -1);
  else if (!/^[a-z0-9][a-z0-9.-]*$/.test(host)) throw new RangeError('服务器地址不对，请填 IP 或域名');
  const port = Number(value == null || value === '' ? 22 : value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new RangeError('SSH 端口要填 1 到 65535 的整数');
  return { host, port, name: port === 22 ? host : `[${host}]:${port}` };
}

const fingerprint = (key) => 'SHA256:' + crypto.createHash('sha256')
  .update(Buffer.from(key.split(' ')[1], 'base64')).digest('base64').replace(/=+$/, '');

function writePrivate(file, content) {
  const tmp = file + '.' + crypto.randomBytes(8).toString('hex');
  try {
    fs.writeFileSync(tmp, content, { flag: 'wx', mode: 0o600 }); // guard:ok 先写临时文件再改名，本身就是原子的
    fs.renameSync(tmp, file);
  } finally { fs.rmSync(tmp, { force: true }); }
}

function productHostKeys(stateDir, ssh) {
  const file = path.resolve(stateDir, 'known_hosts');
  const config = path.resolve(stateDir, 'ssh_config');
  // 用 -F 传配置文件路径，Windows 上用户名带空格时，新窗口和复制的命令也能用同一份记录。
  const filename = file.split(path.sep).join('/').replace(/%/g, '%%');
  if (/[\r\n"]|\$\{/.test(filename)) throw new Error('数据目录路径无法用于 SSH 配置');
  writePrivate(config, `StrictHostKeyChecking yes\nUserKnownHostsFile "${filename}"\nGlobalKnownHostsFile none\nUpdateHostKeys no\nCheckHostIP no\n`);
  const scanner = ssh.replace(/ssh(\.exe)?$/i, 'ssh-keyscan$1');
  let pending;

  function lines() {
    try { return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean); }
    catch (e) { if (e.code === 'ENOENT') return []; throw e; }
  }
  function saved(name, records = lines()) {
    const line = records.find((l) => l.startsWith(name + ' '));
    return line ? line.slice(name.length + 1) : '';
  }
  function lookup(host, port) {
    const key = saved(endpoint(host, port).name);
    return key ? { type: key.split(' ')[0], fp: fingerprint(key) } : null;
  }
  async function scan({ host, port, name }) {
    const old = saved(name);
    const out = await new Promise((resolve, reject) => {
      execFile(scanner, ['-T', '6', '-p', String(port), '-t', 'ed25519,ecdsa,rsa', host],
        { timeout: 15000, maxBuffer: 65536, windowsHide: true }, (err, stdout) => {
          if (!err) return resolve(stdout);
          const msg = err.code === 'ENOENT' ? '找不到 ssh-keyscan，请检查本机的 OpenSSH 客户端。' : '没取到服务器指纹，请检查地址、端口和网络后重试。';
          reject(new Error(msg));
        });
    });
    const keys = [];
    for (const line of out.split(/\r?\n/)) {
      const m = /^(\S+)\s+(ssh-ed25519|ecdsa-sha2-nistp(?:256|384|521)|ssh-rsa)\s+([A-Za-z0-9+/]+=*)\s*$/.exec(line);
      if (m && m[1] === name) keys.push(m[2] + ' ' + m[3]);
    }
    // 一台服务器可能有多把主机密钥。优先认已经确认的那把，首次才按算法挑一把给用户核对。
    const key = keys.includes(old) ? old : keys.find((k) => k.startsWith('ssh-ed25519 ')) || keys.find((k) => k.startsWith('ecdsa-')) || keys[0];
    if (!key) throw new Error('没读到可核对的主机公钥，请检查服务器的 SSH 配置。');
    const token = key === old ? '' : crypto.randomBytes(24).toString('hex');
    pending = token ? { name, key, old, token, until: Date.now() + 5 * 60000 } : null;
    return { host, port, type: key.split(' ')[0], fingerprint: fingerprint(key), previous: old ? fingerprint(old) : '', token };
  }
  function confirm(name, token) {
    const p = pending, records = lines();
    if (!p || p.name !== name || p.token !== token || p.until <= Date.now() || saved(name, records) !== p.old) {
      return null;
    }
    // 只写刚才显示过的那把公钥；即使确认时网络对端又变了，随后的严格校验也会挡住。
    writePrivate(file, records.filter((l) => !l.startsWith(name + ' ')).concat(name + ' ' + p.key).join('\n') + '\n');
    pending = null;
    return fingerprint(p.key);
  }
  return { config, lookup, scan, confirm };
}

module.exports = { endpoint, productHostKeys };
