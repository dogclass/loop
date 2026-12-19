'use strict';
const crypto = require('crypto');
const { readSecret } = require('./caller-auth.js');
const { signedBytes, keyDir, codeAction } = require('../remote/window-proof.js');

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
// 只接在回环本机控制面。用户点发送时还没有最终的会话号、快照和附件指纹。
// 验过完整窗口请求才给这一次动作签最终指令；不接受请求提供的公钥，也不在控制面创建密钥。
function codeWindow(dir) {
  let signer;
  const verify = (route, body) => {
    signer ||= windowSigner(dir, false);
    require('./node-approval.js').acceptAction(dir, signer.publicKey, codeAction('code-request', route, body), body.windowProof);
    return grant(route, body);
  };
  // 已配对手机的请求只在控制面进程内经加密通道传进来，外部 HTTP 没有这个身份；
  // 手机分级和配对校验由会话自己做，这里只按与窗口相同的绑定签这一次动作。
  verify.phone = (route, body) => {
    signer ||= windowSigner(dir, false);
    return grant(route, body);
  };
  return verify;
  function grant(route, body) {
    const { action, id, env, aid, qid } = body;
    const turn = route === '/flow/code/revert' ? action === 'edit-restart' :
      route === '/flow/code/session' && ['send', 'queue-send', 'plan-execute', 'plan-revise'].includes(action);
    const decisionId = route === '/flow/code/session' && (action === 'approve' ? aid : action === 'answer' ? qid : '');
    return (kind, node, value) => {
      if (id && id !== value.sessionId || !id && env !== 'node:' + node ||
          !(turn && kind === 'code-turn' || decisionId && kind === 'code-decision' && decisionId === value.id)) {
        throw Error('指令与窗口核准的 Code 操作不符');
      }
      return signer.sign(codeAction(kind, node, value));
    };
  }
}
module.exports = { windowSigner, codeWindow };
