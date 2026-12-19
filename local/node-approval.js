'use strict';
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const proto = require('../remote/node-proto.js');
const { signedBytes } = require('../remote/window-proof.js');
const { writeJson } = require('../remote/jsonfile.js');

function refuse(why) { throw Error('本机拒绝：' + why); }
function verifyProof(publicKey, action, p, now, lifetime, skew = 0) {
  if (!publicKey) refuse('本机没有窗口公钥，不能核对开跑批准');
  const fingerprint = crypto.createHash('sha256').update(publicKey.export({ type: 'spki', format: 'der' })).digest('hex');
  if (publicKey.asymmetricKeyType !== 'ed25519' || p?.key !== fingerprint ||
      typeof p.signature !== 'string' || !/^[a-f0-9]{128}$/.test(p.signature) ||
      typeof p.nonce !== 'string' || !/^[a-f0-9]{32}$/.test(p.nonce) ||
      !crypto.verify(null, signedBytes(action, p), publicKey, Buffer.from(p.signature, 'hex')))
    refuse('窗口签名与任务不符');
  if (!Number.isSafeInteger(p.at) || p.at > now + skew || now - p.at > lifetime) refuse('批准时间无效');
}
// 即时操作的签名两分钟内有效（另容两分钟时钟偏差），记录留十分钟足够防重放；开跑批准有效两小时，留三天。
const ACTION_KEEP = 10 * 60e3, APPROVE_KEEP = 3 * 864e5, NONCE_MAX = 20000;
function nonces(dir, now, fileName = 'node-nonces.json') {
  const file = path.join(dir, fileName);
  let used;
  try { used = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { if (e.code !== 'ENOENT') refuse('无法读取批准记录'); used = {}; }
  if (!used || typeof used !== 'object' || Array.isArray(used)) refuse('无法读取批准记录');
  for (const [key, row] of Object.entries(used)) {
    if (!Number.isFinite(row?.at) || now - row.at > (row.action ? ACTION_KEEP : APPROVE_KEEP)) delete used[key];
  }
  // 清过期后仍超上限只可能是短时间内大量有效签名：宁可拒这一次，也不丢还在有效期内的记录。
  if (Object.keys(used).length >= NONCE_MAX) refuse('批准记录过多，请稍后再试');
  return { file, used };
}
// 即时操作没有派单换 attempt 的重试语义。验签和持久登记之间不让出事件循环。
function acceptAction(dir, publicKey, action, proof, now = Date.now()) {
  verifyProof(publicKey, action, proof, now, 120000, 120000);
  // 本机控制面与节点是两个进程，去重记录分开写。
  const { file, used } = nonces(dir, now, action.action === 'code-request' ? 'code-request-nonces.json' : undefined);
  if (Object.hasOwn(used, proof.nonce)) refuse('批准重放');
  used[proof.nonce] = { at: proof.at, action: action.action };
  if (!writeJson(file, used, undefined, { durable: true })) refuse('无法保存批准记录');
}
// N1 ④ 验收命令自动找：不在允许清单里的，只放行常见测试入口（npm test、pytest 等），而且得是本机在这个项目里自己认出来的
function autoVerify(project, cmd) {
  const verifyMod = require('../remote/flow-verify.js');
  if (!verifyMod.commonEntry(cmd) || !project.path) return false;
  try { return verifyMod.suggest(project.path).some(x => x.cmd === cmd); } catch { return false; }
}
// unattended：每单沙箱通过检测的 Linux 执行节点（12-02 用户定：跟 VPS 一样直接接单，不逐单点允许开跑）。
// 只免窗口签名，项目、执行者、验收清单照样核对。
function accept(dir, publicKey, spec, config, now = Date.now(), platform = process.platform, { unattended = false } = {}) {
  try { proto.checkSpec(spec); } catch { refuse('派单字段无效'); }
  if (platform === 'win32' && spec.taint === true) refuse('外部来源的单不在本机跑');
  const p = spec.approval, hash = proto.specHash(spec);
  // N1 ④ 允许开跑只问一次：这台电脑的节点设置里记着这个文件夹「允许，以后不用再问」（只有本机窗口能写），
  // 没带窗口签名的单也接；带了签名照常核对。外部来源的单、敏感目录插件由控制面照旧停下来问
  const trusted = !unattended && !p && spec.taint !== true && require('./node-config.js').trustedStart(config, config.projects.find(x => x.id === spec.project));
  if (!unattended && !trusted) {
    verifyProof(publicKey, { action: 'node-approve', id: spec.id, specHash: hash }, p, now, 7200000);
  }
  const project = config.projects.find(x => x.id === spec.project);
  if (!project) refuse('项目未登记（这个文件夹没加进这台电脑）：到「设置 → 这台电脑」把它加进来');
  if (!project.executors.includes(spec.executor)) refuse('项目未允许这个执行者（这个文件夹没勾这个 AI）：到「设置 → 这台电脑」的文件夹里勾上它');
  // 内置改名检查不跑任何命令（本机进程里只读核对副本），不用进允许清单
  if (spec.verify && !project.verify.includes(spec.verify) && !require('../remote/flow-verify.js').isBuiltin(spec.verify) && !autoVerify(project, spec.verify)) refuse('验收命令不在允许清单（这条检查命令你还没同意过）：在单子上点「加进允许清单并开跑」，或到「设置 → 这台电脑」给这个文件夹加上它');
  if (spec.redSha256 && !project.path) refuse('项目路径缺失');
  if (project.path) require('../remote/redlines.js').atStart(project.path, spec.redSha256);
  for (const cmd of spec.redVerify || []) if (!project.verify.includes(cmd)) refuse('红线验收命令不在允许清单：' + cmd + '，请在节点设置里添加');
  if (unattended || trusted) return project;
  const { file, used } = nonces(dir, now);
  const old = used[p.nonce];
  if (old && (old.hash !== hash || old.attempt >= spec.attempt || old.count >= 4)) refuse('批准重放');
  used[p.nonce] = { hash, at: p.at, attempt: spec.attempt, count: (old?.count || 0) + 1 };
  if (!writeJson(file, used)) refuse('无法保存批准记录');
  return project;
}
module.exports = { accept, acceptAction, refuse, NONCE_MAX };
