'use strict';
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { keyDir, signedBytes, codeAction } = require('../../window-proof.js');

function testWindow(confDir) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pub = publicKey.export({ format: 'der', type: 'spki' });
  const key = crypto.createHash('sha256').update(pub).digest('hex');
  const dir = path.join(confDir, keyDir);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, key + '.pub'), pub);
  const sign = (b, at = Date.now()) => {
    const proof = { at, key, nonce: crypto.randomBytes(16).toString('hex') };
    return { ...b, windowProof: { ...proof, signature: crypto.sign(null, signedBytes(b, proof), privateKey).toString('hex') } };
  };
  sign.publicKey = publicKey;
  return sign;
}
// 直接驱动节点运行器的用例也走真实窗口签名，避免在启动前就被权限检查拦住。
function approvedCodeRunner(options) {
  const sign = testWindow(options.dir);
  const runner = require('../../../local/node-code-session.js').createNodeCodeSessions({ ...options, publicKey: sign.publicKey });
  let name;
  const signed = (kind, value) => ({ ...value, windowProof: sign(codeAction(kind, name, value)).windowProof });
  return { ...runner,
    startTurn(spec, cfg) {
      name = cfg.name || 'test-node';
      runner.startTurn(signed('code-turn', spec), { ...cfg, name });
    },
    applyDecisions(ds) { runner.applyDecisions(ds.map(d => signed('code-decision', d))); }
  };
}
module.exports = { testWindow, approvedCodeRunner };
