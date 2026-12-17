'use strict';
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const proto = require('../remote/node-proto.js');
const { signedBytes } = require('../remote/window-proof.js');
const { writeJson } = require('../remote/jsonfile.js');

function refuse(why) { throw Error('本机拒绝：' + why); }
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
    if (!publicKey) refuse('本机没有窗口公钥，不能核对开跑批准');
    const fingerprint = crypto.createHash('sha256').update(publicKey.export({ type: 'spki', format: 'der' })).digest('hex');
    if (p?.key !== fingerprint || !/^[a-f0-9]{128}$/.test(p.signature) || !/^[a-f0-9]{32}$/.test(p.nonce) ||
        !crypto.verify(null, signedBytes({ action: 'node-approve', id: spec.id, specHash: hash }, p), publicKey, Buffer.from(p.signature, 'hex')))
      refuse('窗口签名与任务不符');
    if (!Number.isSafeInteger(p.at) || p.at > now || now - p.at > 7200000) refuse('批准时间无效');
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
  const file = path.join(dir, 'node-nonces.json');
  let used;
  try { used = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { if (e.code !== 'ENOENT') refuse('无法读取批准记录'); used = {}; }
  for (const [key, row] of Object.entries(used)) if (now - row.at > 3 * 864e5) delete used[key];
  const old = used[p.nonce];
  if (old && (old.hash !== hash || old.attempt >= spec.attempt || old.count >= 4)) refuse('批准重放');
  used[p.nonce] = { hash, at: p.at, attempt: spec.attempt, count: (old?.count || 0) + 1 };
  if (!writeJson(file, used)) refuse('无法保存批准记录');
  return project;
}
module.exports = { accept, refuse };
