'use strict';
const fs = require('fs');
const path = require('path');
const { createHash } = require('crypto');
const local = path.join(__dirname, '..', 'local');
const shared = [
  'node-code.js', 'tools-policy.js', 'tools-policy.json', 'actions.js', 'executor-caps.js', 'tools.js', 'tools-quarantine.js', 'tools-switch.js', 'tools-toml.js', 'node-proto.js', 'flow-view.js', 'flow-file.js', 'node-protection.js', 'node-output.js', 'node-gateway.js', 'flow-gateway.js', 'run-slots.js', 'platform/run-sampler.js',
  'flow-acct-cost.js', 'flow-classify.js', 'flow-context.js', 'flow-model.js', 'flow-private-output.js',
  'flow-recovery.js', 'flow-relay.js', 'flow-verify.js', 'redlines.js', 'window-proof.js', 'sandbox.js', 'release-manifest.js',
  'agy-progress.js', 'agy-readonly.js', 'exec-act.js', 'proc-cpu.js', 'free-health.js', 'ai.js', 'claude-quota.js', 'jsonfile.js', 'file-update.js', 'opencode-auth.js',
  'platform/index.js', 'platform/paths.js', 'platform/linux.js', 'platform/win32.js', 'platform/account-cli.js',
  'platform/job-power.ps1', 'platform/node-logon.ps1', 'platform/node-activity.ps1', 'platform/worker-update.js',
  'platform/worker-ssh.js', 'platform/ssh-env.js', 'platform/account-lockers.ps1', 'platform/account-procs.js', 'platform/agy-credential.ps1',
  'platform/private-file.ps1', 'platform/ps-host.js', 'platform/ps-host.ps1', 'platform/proc-cpu.ps1', 'account-dedupe.js', 'ai-balance.js', 'codex-usage-files.js', 'features.js',
  'flow-acct.js', 'flow-size.js', 'gateway-core.js', 'gateway-trace.js', 'gateway-plan.js', 'gateway-sync.js', 'gateway.js', 'time.js',
  'code-driver.js', 'acp-client.js', 'code-codex.js', 'code-perm-mcp.js', 'code-write-gate.js', 'code-view.js', 'snap-store.js', 'snap-big.js', 'code-fork.js', 'flow-chat-pick.js', 'sensitive-places.js'
];
function digestFiles(root, files, read = f => fs.readFileSync(path.join(root, f))) {
  const hash = createHash('sha256');
  for (const f of [...files].sort()) {
    let sum;
    try { sum = createHash('sha256').update(read(f).toString('utf8').replace(/\r\n/g, '\n')).digest('hex'); }
    catch (e) { if (e.code !== 'ENOENT') throw e; sum = 'missing'; }
    hash.update(f + '\0' + sum + '\n');
  }
  return hash.digest('hex');
}
// 可交付的程序文件只从此清单读；项目、状态目录和未跟踪的同名模式文件均不打包。
const personalFiles = [
  'node-events.js', 'agy-update.js',
  'caller-auth.js', 'linux-box.js', 'node-accounts.js', 'node-agent.js', 'node-apply.js', 'node-approval.js',
  'node-claude-permission.js', 'node-cli.js', 'node-code-session.js', 'node-config.js', 'node-console.js', 'node-executor.js', 'node-logon.js',
  'node-session.js', 'node-hybrid.js', 'node-work.js', 'slot-proxy.js', 'project-map.js', 'snap-build.js', 'node-recipe.js', 'media-recipes.js', 'media-run.js', 'media-tools.js', 'git-tool.js', 'exec-tools.js', 'opencode-bin.js', 'mini-npm.js', 'window-sign.js', 'win-ps.js', 'win-box/account.js', 'win-box/acl.ps1',
  'win-box/job-home.js', 'win-box/maintenance.js', 'win-box/setup.ps1', 'win-box/undo.ps1', 'win-box/vpsc-box.cs'
];
function localDigest() { return digestFiles(local, personalFiles); }
function combine(personal, remote) { return createHash('sha256').update(personal + remote).digest('hex'); }
function archive() {
  const files = {};
  function collect(prefix, root, names) {
    return digestFiles(root, names, name => {
      const file = path.join(root, name);
      if (!fs.lstatSync(file).isFile()) throw Error('程序归档只接受普通文件');
      const bytes = fs.readFileSync(file);
      files[prefix + '/' + name] = bytes.toString('base64');
      return bytes;
    });
  }
  const version = combine(collect('local', local, personalFiles), collect('remote', __dirname, shared));
  if (Object.keys(files).length !== personalFiles.length + shared.length) throw Error('当前安装包缺少执行机文件，请使用完整源码版窗口更新');
  const bytes = require('zlib').gzipSync(Buffer.from(JSON.stringify(files)));
  return { version, bytes, sha256: createHash('sha256').update(bytes).digest('hex') };
}
let cached;
function codeVersion() {
  if (cached) return cached;
  try {
    // 独立 VPS 只装 remote，以随本版本分发的节点端摘要为准。
    const personal = fs.existsSync(path.join(local, 'node-agent.js')) ? localDigest() : JSON.parse(fs.readFileSync(path.join(__dirname, 'node-code-reference.json'), 'utf8'));
    return cached = combine(personal, digestFiles(__dirname, shared));
  } catch { return undefined; }
}
if (require.main === module) process.stdout.write(JSON.stringify(localDigest()) + '\n');
const workerFiles = () => [...shared.map(f => 'remote/' + f), ...personalFiles.map(f => 'local/' + f)];
module.exports = { archive, digestFiles, codeVersion, localDigest, workerFiles };
