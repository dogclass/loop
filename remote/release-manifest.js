'use strict';
// 发行密钥共用，签名用途不共用。旧工具没有 kind，签名原文已有 loop-tool-1 前缀。
const crypto = require('node:crypto');

// 两个前缀和序列化方式固定在这里，调用方不能给插件验签传入工具的签名原文。
const toolText = m => JSON.stringify(['loop-tool-1', m.tool, m.platform, m.version, m.license || '', m.source || '',
  (m.files || []).map(f => [f.name, f.gz, f.sha256, f.size, f.gzSize])]);

// 插件覆盖除顶层 sig 以外的整份 JSON。对象键排序，数组顺序保留。
function pluginText(m) {
  const { sig, ...payload } = m;
  return JSON.stringify(['loop-plugin-1', payload], (_k, v) => v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v);
}

function verifySignature(kind, manifest, pubkey) {
  if (!manifest || manifest.v !== 1 || typeof manifest.sig !== 'string') return false;
  let signedText;
  if (kind === 'tool' && (manifest.kind === undefined || manifest.kind === 'tool')) signedText = toolText;
  else if (kind === 'plugin' && manifest.kind === 'plugin') signedText = pluginText;
  else return false;
  try {
    const key = pubkey?.type === 'public' ? pubkey : crypto.createPublicKey(pubkey);
    const sig = Buffer.from(manifest.sig, 'base64');
    return key.asymmetricKeyType === 'ed25519' && sig.length === 64 && sig.toString('base64') === manifest.sig &&
      crypto.verify(null, Buffer.from(signedText(manifest)), key, sig);
  } catch { return false; }
}

module.exports = { verifySignature, toolText, pluginText };
