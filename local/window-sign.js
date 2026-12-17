'use strict';
const crypto = require('crypto');
const { readSecret } = require('./caller-auth.js');
const { signedBytes, keyDir } = require('../remote/window-proof.js');

function windowSigner(dir, create = true) {
  // RFC 8410 的 Ed25519 PKCS#8 前缀，后接独立生成的 32 字节私钥种子。
  const seed = readSecret(dir, 'window-signing.key', create, true);
  const der = Buffer.from('302e020100300506032b657004220420' + seed, 'hex');
  const privateKey = crypto.createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
  const pub = crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'der' });
  const key = crypto.createHash('sha256').update(pub).digest('hex');
  // 跟现有主隧道一起装公钥。按指纹存，让个人版和发行版可以同时连接。
  // 子 shell 里的 umask、cd 不影响隧道；只发布写完整的公钥。
  const install = `(set -e; umask 077; cd ~/.config/vpsc; mkdir -p ${keyDir}; test ! -L ${keyDir}; chmod 700 ${keyDir}; cd ${keyDir}; t=$(mktemp .pub.XXXXXXXX); ` +
    `trap 'rm -f "$t"' EXIT; printf %s '${pub.toString('base64')}' | base64 -d > "$t"; mv -fT "$t" ${key}.pub)`;
  function sign(b) {
    const proof = { key, at: Date.now(), nonce: crypto.randomBytes(16).toString('hex') };
    return { ...proof, signature: crypto.sign(null, signedBytes(b, proof), privateKey).toString('hex') };
  }
  return { install, sign, privateText: text => text.includes(seed), publicKey: crypto.createPublicKey(privateKey) };
}
module.exports = { windowSigner };
