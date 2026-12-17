'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const B = require('../remote/backup.js');

const defaultDir = () => path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), '.local/share'), 'vpsc', 'backup');
function keyRequest(dir, pass, confirm) {
  if (typeof pass !== 'string' || !pass || pass !== confirm) throw Error('请输入两次相同的非空口令');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, 'backup-key.pem');
  if (!fs.existsSync(file)) {
    // 私钥文件也会存进密码管理器：口令太短的话，拿到 PEM 就能离线猜出来
    if ([...pass].length < 12) throw Error('口令至少 12 个字符（建议用密码管理器生成）');
    const { privateKey } = crypto.generateKeyPairSync('x25519');
    B.createKey(file, privateKey.export({ format: 'pem', type: 'pkcs8', cipher: 'aes-256-cbc', passphrase: pass }));
  }
  let pub;
  try {
    const pem = fs.readFileSync(file, 'utf8');
    if (!pem.startsWith('-----BEGIN ENCRYPTED PRIVATE KEY-----')) throw Error();
    pub = crypto.createPublicKey(crypto.createPrivateKey({ key: pem, passphrase: pass }));
    if (pub.asymmetricKeyType !== 'x25519') throw Error();
  } catch { throw Error('原私钥打不开，请核对目录和原口令'); }
  const bytes = B.der(pub);
  return { action: 'backup-key', id: 'backup.pub', publicKey: bytes.toString('base64'), sha256: B.digest(bytes).toString('hex') };
}
async function pull(dir, items, download, ack) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  B.clean(dir);
  for (const { name, sha256 } of items) {
    if (!B.NAME.test(name) || B.NAME.exec(name)[2] !== sha256) throw Error('备份清单格式不对');
    const file = path.join(dir, name);
    if (!fs.existsSync(file)) {
      await B.saveStream(dir, await download(name), hash => {
        if (hash !== sha256) throw Error('SHA-256 校验失败：' + name);
        return name;
      });
    } else {
      const hash = crypto.createHash('sha256');
      for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
      if (hash.digest('hex') !== sha256) throw Error('本机已有文件 SHA-256 不符：' + name);
    }
    B.retain(dir, 8);
    await ack(name);
  }
}
function download(port, token, name) {
  return new Promise((resolve, reject) => {
    const r = http.get({ host: '127.0.0.1', port, path: '/flow/backup-download?name=' + encodeURIComponent(name),
      agent: false, headers: { 'x-vpsc-token': token, 'x-vpsc-window': '1' } }, res => {
      if (res.statusCode === 200) resolve(res);
      else { res.resume(); reject(Error('备份下载 HTTP ' + res.statusCode)); }
    });
    r.setTimeout(60e3, () => r.destroy(Error('备份下载超时')));
    r.on('error', reject);
  });
}
module.exports = { keyRequest, pull, download, defaultDir };
