'use strict';
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { keyDir, signedBytes } = require('../../window-proof.js');

function testWindow(confDir) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pub = publicKey.export({ format: 'der', type: 'spki' });
  const key = crypto.createHash('sha256').update(pub).digest('hex');
  const dir = path.join(confDir, keyDir);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, key + '.pub'), pub);
  return (b, at = Date.now()) => {
    const proof = { at, key, nonce: crypto.randomBytes(16).toString('hex') };
    return { ...b, windowProof: { ...proof, signature: crypto.sign(null, signedBytes(b, proof), privateKey).toString('hex') } };
  };
}
module.exports = { testWindow };
