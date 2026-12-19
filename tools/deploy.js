#!/usr/bin/env node
'use strict';
// 把 remote/ 推到 VPS 的 ~/vps-console 并运行 install.sh（可反复运行）
//
// 不是直接覆盖：传到一半断了（比如新加的 flow-context.js 没传上去），flow.js 的 require 会让 agent 起不来，又没有上一版可退。
// 现在分五步：
//   1. 本机先查：每个 .js 语法、每个 require('./x') 都在上传清单里、remote/test 的单元测试全过
//   2. 只读检查 VPS 上的在跑单，通过后传到 ~/vps-console.incoming/（真目录不动）
//   3. 远端核对：每个文件的 sha256 和本机一致（传不完整就停）、node --check / bash -n 再过一遍
//   4. 切换：当前版本里这些文件先备份到 ~/vps-console.prev/，再逐个改名换进去（同一磁盘上的 rename，没有半截文件）
//   5. 跑 install.sh，然后看 agent 是不是活着（systemd active + 带身份的 /ping 返回本次进程和入口摘要）；不行就自动换回上一版、重启 agent
// 目录本身 2 GB 多（cloudcli / codex / 同步引擎都在里面），所以按文件换，不整目录拷。
// 要手动退回上一版：node tools/deploy.js --rollback；只做本机检查不上传：--check
const { spawnSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

// 退出码 44 专指首次安装还没有任务文件，权限、连接和解析出错都要提示。
function checkJobs(read, force = false) {
  if (read.error || (read.status !== 0 && read.status !== 44)) {
    const why = read.error?.message || read.stderr?.trim() || 'SSH 退出码 ' + read.status;
    return { ok: force, message: '读不了 VPS 的 jobs.json：' + why };
  }
  if (read.status === 44) return { ok: true, message: '' };
  let jobs;
  try { jobs = JSON.parse(read.stdout); }
  catch { return { ok: force, message: 'VPS 的 jobs.json 不是有效的 JSON' }; }
  if (!Array.isArray(jobs) || jobs.some(j => !j || typeof j.status !== 'string'))
    return { ok: force, message: 'VPS 的 jobs.json 应该是带状态的任务数组' };
  const active = jobs.filter(j => (!j.node || j.node === 'vps') && ['preparing', 'running', 'verifying', 'settling', 'applying'].includes(j.status));
  if (!active.length) return { ok: true, message: '' };
  return { ok: force, message: '部署会打断以下本机单：\n' + active.map(j => j.id + ' ' + j.title).join('\n') };
}
// 随体检脚本送到远端执行，令牌在远端进程内读取，不写进命令行、脚本或错误信息。
async function probeAgent(pid, expected, { request = fetch, home = require('os').homedir(), read = require('fs').readFileSync } = {}) {
  if (!Number.isSafeInteger(pid) || pid < 1) return '没有运行中的主进程';
  const path = require('path');
  let legacy = false;
  try {
    if (!expected) { // 退回时按实际备份核对。旧入口只返回时间。
      const old = read(path.join(home, 'vps-console.prev', 'agent.js'), 'utf8').replace(/\r\n/g, '\n');
      expected = require('crypto').createHash('sha256').update(old).digest('hex');
      legacy = old.includes("if (p === '/ping') return send(res, 200, { t: Date.now() });");
    }
    const token = read(path.join(home, '.config', 'vpsc', 'token'), 'utf8').trim();
    if (!/^[a-f0-9]{48}$/.test(token)) return '主令牌格式不对';
    const r = await request('http://127.0.0.1:7690/ping', {
      headers: { 'x-vpsc-token': token }, redirect: 'error', signal: AbortSignal.timeout(3000),
    });
    if (r.status !== 200) { await r.body?.cancel(); return 'HTTP ' + r.status; }
    let data = Buffer.alloc(0);
    for await (const chunk of r.body) {
      if (data.length + chunk.byteLength > 1024) return '体检响应过大';
      data = Buffer.concat([data, chunk]);
    }
    const j = JSON.parse(data.toString('utf8'));
    if (!Number.isSafeInteger(j?.t) || Math.abs(j.t - Date.now()) > 30000) return '响应时间无效';
    if (legacy && j.pid === undefined && j.build === undefined) return '';
    if (j.pid !== pid) return '主进程不匹配';
    if (j.build !== expected) return '入口版本不匹配';
    return '';
  } catch { return '体检读写失败或响应无效'; }
}

function healthScript(expected = '') {
  if (expected && !/^[a-f0-9]{64}$/.test(expected)) throw Error('入口摘要格式不对');
  return String.raw`
runtime=/usr/bin/node
"$runtime" -e 'process.exit(typeof fetch === "function" ? 0 : 1)' 2>/dev/null || runtime="$HOME/vps-console/node22/bin/node"
[ -x "$runtime" ] || { echo "!! 没有可运行体检的 Node 18+，请检查安装结果"; exit 1; }
for i in $(seq 1 15); do
  sleep 1
  st=$(systemctl --user is-active vpsc-agent || true)
  [ "$st" = active ] || continue
  pid=$(systemctl --user show -p MainPID --value vpsc-agent)
  if "$runtime" - "$pid" <<'VPSC_HEALTH'
(${probeAgent.toString()})(Number(process.argv[2]), '${expected}').then(reason => {
  if (reason) { console.error(reason); process.exitCode = 1; }
});
VPSC_HEALTH
  then
    [ "$pid" = "$(systemctl --user show -p MainPID --value vpsc-agent)" ] || continue
    echo "agent 正常（HTTP 200）"; exit 0
  fi
done
echo "!! agent 体检失败：systemd=$st，请在主机查看 vpsc-agent 日志"
exit 1
`;
}
module.exports = { checkJobs, probeAgent, healthScript };
if (require.main !== module) return;

const { ROOT, SSH_BIN, SCP_BIN, target, common, PORT } = require('./vps-conn.js');
const { sshEnv } = require('../remote/platform/ssh-env.js');
const REMOTE = path.join(ROOT, 'remote');
const { execFileSync } = require('child_process');
const gitOut = (...a) => execFileSync('git', ['-C', ROOT, ...a], { encoding: 'utf8' }).trim();
const DEPLOYED = path.join(ROOT, '.state', 'deployed.json');
const FULL_LOCAL = process.argv.includes('--full');

const FILES = ['plugins.js', 'plugin-manifest.js', 'plugin-sandbox.js', 'plugin-channel.js', 'mail-signal.js', 'release-manifest.js', 'plugins/loop.test-lock/plugin.json', 'plugins/loop.test-lock/index.js', 'abort-timeout.js', 'features.js', 'actions.js', 'diagnostics-report.js', 'executor-caps.js', 'code-session.js', 'code-driver.js', 'code-view.js', 'code-base.js', 'snap-store.js', 'snap-big.js', 'snap-idle.js', 'code-fork.js', 'code-perm-mcp.js', 'code-write-gate.js', 'code-codex.js', 'tools.js', 'tools-toml.js', 'tools-catalog.js', 'tools-catalog.json', 'tools-catalog-data.json', 'tools-directory.js', 'tools-policy.json', 'tools-policy.js', 'tools-overrides.js', 'tools-own.js', 'tools-nominate.js', 'tools-refresh/policy-doc.js', 'tools-icons.js', 'tools-control.js', 'tools-taxonomy.js', 'tools-score.js', 'tools-quarantine.js', 'tools-switch.js', 'tools-refresh/collect.js', 'tools-refresh/discover.js', 'tools-refresh/generate.js', 'tools-refresh/network.js', 'tools-refresh/run.js', 'tools-refresh/scan.js', 'tools-refresh/seeds.json', 'tools-refresh/vet.js', 'tools-refresh/wheel.js', 'acp-client.js', 'acp-policy.js', 'flow-chat-agy.js', 'text-model.js', 'tmux-idle.js', 'platform/account-cli.js', 'platform/account-procs.js', 'board.js', 'board-store.js', 'board-github.js', 'cloud-account.js', 'phone-relay.js', 'phone-push.js', 'gateway.js', 'gateway-core.js', 'gateway-trace.js', 'gateway-plan.js', 'node-gateway.js', 'gateway-sync.js', 'flow-gateway.js', 'run-slots.js', 'platform/run-sampler.js', 'agent.js', 'ws-client.js', 'feishu-frame.js', 'feishu-app.js', 'backup.js', 'window-proof.js', 'ai.js', 'ai-balance.js', 'opencode-auth.js', 'codex-usage-files.js', 'account-dedupe.js', 'account-reap.js', 'codex-mcp.js', 'flow.js', 'sandbox.js', 'flow-acct.js', 'flow-acct-cost.js', 'flow-mcp.js', 'flow-output-store.js', 'flow-outline.js', 'flow-job-file.js', 'flow-solo.js', 'flow-hook.js', 'flow-chat.js', 'flow-chat-pick.js', 'flow-allow.js', 'flow-pipe.js', 'flow-model.js', 'flow-preview.js', 'flow-team.js', 'flow-suggest.js', 'flow-size.js', 'flow-usage.js', 'flow-ledger.js', 'flow-products.js', 'loopdata.js', 'flow-rules.js', 'flow-repo.js', 'flow-rootcause.js', 'flow-memory.js', 'node-presence.js', 'reldate.js', 'file-update.js', 'flow-idle-auto.js', 'flow-learn.js', 'flow-classify.js', 'flow-private-output.js', 'flow-recovery.js', 'node-protection.js', 'free-health.js', 'agy-progress.js', 'agy-readonly.js', 'exec-act.js', 'proc-cpu.js', 'flow-batch.js', 'flow-place.js', 'flow-chain.js', 'flow-pace.js', 'flow-changelog.js', 'flow-relay.js', 'flow-context.js', 'flow-verify.js', 'redlines.js', 'flow-beat.js', 'flow-patrol.js', 'flow-steps.js', 'flow-month.js', 'flow-orphan.js', 'flow-nodes.js', 'node-proto.js', 'flow-view.js', 'flow-file.js', 'sensitive-places.js', 'node-code.js', 'node-code-reference.json', 'node-output.js', 'platform/linux.js', 'platform/win32.js', 'platform/private-file.ps1', 'platform/ps-host.js', 'platform/ps-host.ps1', 'platform/proc-cpu.ps1', 'platform/account-lockers.ps1', 'platform/agy-credential.ps1', 'platform/job-power.ps1', 'platform/node-logon.ps1', 'platform/node-activity.ps1', 'platform/worker-update.js', 'platform/worker-ssh.js', 'platform/ssh-env.js', 'platform/index.js', 'platform/paths.js', 'jsonfile.js', 'time.js', 'push.js', 'quota-watch.js', 'claude-quota.js', 'flow-lessons.js', 'flow-reply.js', 'brief.js', 'sync.js', 'sync-conf.js', 'gate.js', 'notify.js', 'notify-hook.js', 'hooks.js', 'shadow.js', 'shadow-hook.js', 'vpsc-notify.js', 'vpsc-render.js', 'sessions.js', 'workbench.js', 'ops.js', 'claude-wb.sh', 'term.sh', 'desktop.sh', 'rotate-fec.sh', 'install.sh', 'harden.sh', 'exam.js', 'exam-advice.js', 'exam-budget.js', 'exam-room.js', 'exam-flow.js'];
const WEB = ['web/viewer.html', 'web/wb-bar.js'];
const ALL = [...FILES, ...WEB];

function fail(msg) { console.error('\n失败：' + msg); process.exit(1); }
function run(cmd, args, opts = {}) {
  // run 只用来起 ssh / scp：只带白名单环境（12-10 防封 S1）
  const r = spawnSync(cmd, args, { stdio: opts.input !== undefined ? ['pipe', 'inherit', 'inherit'] : 'inherit', input: opts.input, env: sshEnv() });
  if (r.status !== 0 && !opts.soft) fail(`${path.basename(cmd)} 退出码 ${r.status}`);
  return r.status;
}
const ssh = (cmd, opts) => run(SSH_BIN, [...common, '-p', PORT, ...(opts && opts.tty ? ['-t'] : []), target, cmd], opts);
const sshScript = (script, opts) => run(SSH_BIN, [...common, '-p', PORT, target, 'bash -s'], { ...opts, input: script });

// ---------------------------------------------------------------- 退回上一版（手动）
// 只换回 .prev 里备份的文件；这次部署新加的文件（.prev/.new-files 里记着）删掉
const ROLLBACK = String.raw`
APP=~/vps-console; PREV=~/vps-console.prev
[ -d "$PREV" ] || { echo "没有上一版备份（~/vps-console.prev）"; exit 2; }
cd "$PREV"
find . -type f ! -name .new-files -printf '%P\n' | while IFS= read -r f; do mkdir -p "$(dirname "$APP/$f")"; cp -p "$f" "$APP/$f.rb.tmp" && mv -f "$APP/$f.rb.tmp" "$APP/$f"; done
[ -f .new-files ] && while IFS= read -r f; do rm -f "$APP/$f"; done < .new-files
systemctl --user restart vpsc-agent
echo "已换回上一版并重启 agent"
`;
if (process.argv.includes('--rollback')) { sshScript(ROLLBACK); console.log('\n已退回上一版。'); process.exit(0); }

// ---------------------------------------------------------------- 1. 本机检查
console.log('== 本机检查');
// 内置插件只签打包副本。--check 仍检查源文件，不依赖发行私钥。
let pluginStage;
const uploadFile = f => path.join(pluginStage && (f.startsWith('plugins/') || f === 'plugin-release.json') ? pluginStage : REMOTE, f);
// 和远端一致：只有 .sh / .js / .html 远端会去掉 \r，其他（如 Windows 专用的 .ps1，本来就是 CRLF）按原字节核对
const lf = (f) => /\.(sh|js|html)$/.test(f)
  ? fs.readFileSync(uploadFile(f), 'utf8').replace(/\r\n/g, '\n')
  : fs.readFileSync(uploadFile(f));
for (const f of ALL) if (!fs.existsSync(path.join(REMOTE, f))) fail('上传清单里的文件不存在：remote/' + f);
for (const f of ALL.filter((x) => x.endsWith('.js'))) {
  const r = spawnSync(process.execPath, ['--check', path.join(REMOTE, f)], { encoding: 'utf8' });
  if (r.status !== 0) fail(`语法错误 remote/${f}\n${r.stderr}`);
  // 漏传检查：require('./x') 的文件必须也在上传清单里
  // 子目录里的文件（platform/）按它自己所在目录解析 ./x
  for (const m of lf(f).matchAll(/require\(\s*['"]\.\/([^'"]+)['"]\s*\)/g)) {
    const rel = path.posix.join(path.posix.dirname(f), m[1]);
    const dep = rel.endsWith('.js') || rel.endsWith('.json') ? rel : rel + '.js';
    if (!ALL.includes(dep)) fail(`remote/${f} 引用了 ./${dep}，但它不在上传清单（tools/deploy.js 的 FILES）里`);
  }
}
const testsIn = (d) => { try { return fs.readdirSync(d).filter((f) => f.endsWith('.test.js')).map((f) => path.join(d, f)); } catch { return []; } };
const allTests = [...testsIn(path.join(REMOTE, 'test')), ...testsIn(path.join(__dirname, 'test'))];
// 默认：本机只跑改到的测试文件 + 直接用到 local/、remote/platform/ 改动模块的测试（节点、回环在 Windows 上的行为只能本机测），
// 全量交给 VPS（tools/vps-test.js），和本机测试同时跑；--full 本机跑全量。
// 12-06 起不再按依赖图全选：改了 flow.js 这类人人都引用的文件，依赖图会选出九成测试，Windows 上要 15 分钟以上。
{ // 独立 VPS 只装 remote，靠 node-code-reference.json 认节点端代码版本；改了节点文件忘了重算，执行机会一直标「版本不一致」。
  const refFile = path.join(REMOTE, 'node-code-reference.json');
  const now = require(path.join(REMOTE, 'node-code.js')).localDigest();
  let old = '';
  try { old = JSON.parse(fs.readFileSync(refFile, 'utf8')); } catch { /* 没有就重写 */ }
  if (old !== now) {
    fs.writeFileSync(refFile, JSON.stringify(now) + '\n');
    fail('节点端代码摘要已过期，已重写 remote/node-code-reference.json；提交它之后再部署');
  }
}
// 改动 = 上次部署成功的提交（.state/deployed.json）到现在，含没提交的改动。没有记录就本机全量。
let tests = allTests, vpsFull = false;
const head = gitOut('rev-parse', 'HEAD');
const dirtyCode = gitOut('status', '--porcelain', '--', 'remote', 'local', 'tools', 'package.json').split('\n').filter(Boolean).map((l) => l.slice(3).replace(/^.* -> /, ''));
if (!FULL_LOCAL) {
  let base = '';
  try { base = JSON.parse(fs.readFileSync(DEPLOYED, 'utf8')).rev || ''; } catch { /* 第一次 */ }
  try { if (base) gitOut('cat-file', '-e', base + '^{commit}'); } catch { base = ''; }
  if (!base) console.log('没有上次部署的记录，本机跑全量');
  else {
    const changed = [...gitOut('diff', '--name-only', base, 'HEAD').split('\n').filter(Boolean), ...dirtyCode];
    const pick = require('./affected-tests.js').affected(ROOT, changed);
    if (pick.full) console.log(pick.reason + '，本机跑全量');
    else {
      const exists = (f) => fs.existsSync(path.join(ROOT, f));
      const changedTests = changed.filter((f) => /\.test\.js$/.test(f) && exists(f));
      // 按 require 的相对路径解析成仓库里的文件再比（只比文件名会撞：local/public/flow.js 和 remote/flow.js 都叫 flow）
      const winMods = new Set(changed.filter((f) => /^(local\/|remote\/platform\/).*\.js$/.test(f) && !/\/test\//.test(f)));
      const direct = allTests.map((f) => path.relative(ROOT, f).split(path.sep).join('/')).filter((f) => {
        if (!winMods.size) return false;
        const src = fs.readFileSync(path.join(ROOT, f), 'utf8');
        for (const m of src.matchAll(/require\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g)) {
          const rel = path.relative(ROOT, path.resolve(path.dirname(path.join(ROOT, f)), m[1])).split(path.sep).join('/');
          if (winMods.has(rel) || winMods.has(rel + '.js')) return true;
        }
        return false;
      });
      // 界面文件（local/public/）测试多半按文件名读进来跑（readFileSync / require.resolve('../../local/public/' + name)），
      // 不走 require：提到 local/public、又有这个文件名的字符串（'flow.js' 或 public/flow.js'）就算用到（12-11 漏过 pick-preview-ui）
      const uiFiles = changed.filter((f) => f.startsWith('local/public/') && exists(f));
      const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const ui = uiFiles.length ? allTests.map((f) => path.relative(ROOT, f).split(path.sep).join('/')).filter((f) => {
        const src = fs.readFileSync(path.join(ROOT, f), 'utf8');
        if (!src.includes('local/public')) return false;
        return uiFiles.some((u) => src.includes(u) || new RegExp(`(['"]|${esc(path.posix.basename(path.posix.dirname(u)))}/)${esc(path.posix.basename(u))}['"]`).test(src));
      }) : [];
      tests = [...new Set([...changedTests, ...direct, ...ui])].map((f) => path.join(ROOT, f));
      vpsFull = true;
      console.log('从上次部署 ' + base.slice(0, 7) + ' 起改了 ' + changed.length + ' 个文件；依赖图影响 ' + pick.tests.length + ' 个测试文件，' +
        '本机只跑改到的和直接用到 local/ 改动模块的 ' + tests.length + ' 个，其余交给 VPS 全量（同时跑）');
    }
  }
}
// VPS 全量先在后台开跑，和本机测试并行；本机测完再等它的结果。
let vpsJob = null;
if (vpsFull && !process.argv.includes('--check')) {
  if (dirtyCode.length) fail('有没提交的代码改动（' + dirtyCode.slice(0, 3).join('、') + (dirtyCode.length > 3 ? ' 等' : '') + '）：VPS 全量要按提交跑，先提交；或加 --full 在本机跑全量');
  const { stamps } = require('./vps-test.js');
  const done = stamps() || [];
  const inert = require('./affected-tests.js').INERT;
  const reuse = done.find((s) => { try { return gitOut('merge-base', '--is-ancestor', s, 'HEAD') === '' && gitOut('diff', '--name-only', s, 'HEAD').split('\n').filter(Boolean).every((f) => inert.some((re) => re.test(f))); } catch { return false; } });
  if (reuse) console.log('VPS 全量：' + reuse.slice(0, 7) + ' 已跑通过' + (reuse === head ? '' : '，之后只改了文档') + '，沿用');
  else {
    const dir = path.join(ROOT, '.state');
    fs.mkdirSync(dir, { recursive: true });
    vpsJob = { log: path.join(dir, 'vps-test.log'), status: path.join(dir, 'vps-test.status'), at: Date.now() };
    for (const f of [vpsJob.log, vpsJob.status]) fs.rmSync(f, { force: true });
    const out = fs.openSync(vpsJob.log, 'w');
    const wrapper = 'const r=require("child_process").spawnSync(process.execPath,[process.argv[1],process.argv[2]],{stdio:"inherit"});' +
      'require("fs").writeFileSync(process.argv[3],String(r.status===0?0:1))';
    require('child_process').spawn(process.execPath, ['-e', wrapper, path.join(__dirname, 'vps-test.js'), head, vpsJob.status],
      { stdio: ['ignore', out, out], windowsHide: true }).unref();
    fs.closeSync(out);
    console.log('VPS 全量：已在后台开跑（' + head.slice(0, 7) + '），和本机测试同时进行');
  }
}
// --skip-local-tests：本机只做语法和清单检查，单元测试全靠 VPS 全量（同一提交必须已在 VPS 跑过或这次一起跑）。
// 用在本机只剩已知的性能误报、又急着部署的时候。
if (tests.length && process.argv.includes('--skip-local-tests')) console.warn('本机单元测试：按 --skip-local-tests 跳过（' + tests.length + ' 个文件），以 VPS 全量为准');
else if (tests.length) {
  // 和 npm test（tools/run-tests.js）同一个环境：Windows 上预加载删临时目录的重试，不然满负载时真机测试收尾偶发失败
  const env = { ...process.env };
  if (process.platform === 'win32') env.NODE_OPTIONS = [env.NODE_OPTIONS, '--require=' + JSON.stringify(path.join(__dirname, 'test', 'win-rm-preload.js'))].filter(Boolean).join(' ');
  // Windows 限并发、只超时的文件单独复跑一次（见 tools/test/run-files.js）
  const r = require('./test/run-files.js').run(tests, { env });
  if (r.status !== 0) { console.error(r.out.split('\n').filter((l) => /^not ok|error:|expected|actual|单独复跑/.test(l.trim())).slice(0, 30).join('\n')); fail('单元测试没过（' + r.sum + '）'); }
  console.log('单元测试：' + r.sum);
}
if (vpsFull && process.argv.includes('--check')) console.log('（--check：不跑 VPS 全量；正式部署时会跑或沿用记录）');
if (vpsJob) {
  // 全量在 VPS（Linux）上按提交跑一次，通过留记录；同一提交（或之后只改了文档）直接沿用。
  const tick = new Int32Array(new SharedArrayBuffer(4));
  let said = 0;
  while (!fs.existsSync(vpsJob.status)) {
    if (Date.now() - vpsJob.at > 40 * 60e3) fail('VPS 全量 40 分钟没结束（日志 .state/vps-test.log）');
    const min = Math.floor((Date.now() - vpsJob.at) / 60e3);
    if (min >= said + 3) { said = min; console.log('…等 VPS 全量（已 ' + min + ' 分钟）'); }
    Atomics.wait(tick, 0, 0, 2000);
  }
  const log = fs.readFileSync(vpsJob.log, 'utf8').trim();
  if (log) console.log(log);
  if (fs.readFileSync(vpsJob.status, 'utf8').trim() !== '0') fail('VPS 全量测试没过（日志 .state/vps-test.log）');
  console.log('VPS 全量用时 ' + Math.round((Date.now() - vpsJob.at) / 60e3) + ' 分钟');
}
{ // 守卫规则（tools/guard.js）：修过的问题不许回来
  const r = spawnSync(process.execPath, [path.join(__dirname, 'guard.js')], { encoding: 'utf8' });
  if (r.status !== 0) { console.error(r.stdout.trim()); fail('守卫规则没过'); }
  console.log(r.stdout.trim().split('\n').pop());
}
{ // 问题台账（GitHub Issues）：只提示、不拦（没装 gh 或没联网就跳过）
  const r = spawnSync(process.execPath, [path.join(__dirname, 'ledger.js'), 'status'], { encoding: 'utf8', timeout: 20e3 });
  if (r.status === 0 && r.stdout.trim()) console.log(r.stdout.trim());
}
if (!process.argv.includes('--check')) {
  const { stageBuiltins, releaseKeys } = require('./publish-plugin.js');
  pluginStage = path.join(ROOT, 'dist', 'vps-plugins');
  stageBuiltins(pluginStage, fs.readFileSync(path.join(ROOT, 'VERSION'), 'utf8').trim(), releaseKeys());
  FILES.push('plugin-release.json');
  ALL.push('plugin-release.json');
}
// sha256 按 LF 换行算（远端会先去掉 \r 再核对）
const sums = ALL.map((f) => `${crypto.createHash('sha256').update(lf(f)).digest('hex')}  ${f}`).join('\n') + '\n';
if (process.argv.includes('--check')) { console.log('本机检查通过（--check：没有上传）'); process.exit(0); }

// 逐层进入目录：父目录进不去要报错，不能误判成第一次安装。首装时 VPS 可能还没有 node。
const readJobs = `cd "$HOME" || exit 1
for d in .config vpsc flow; do
  if [ ! -e "$d" ] && [ ! -L "$d" ]; then exit 44; fi
  cd "./$d" || exit 1
done
if [ ! -e jobs.json ] && [ ! -L jobs.json ]; then exit 44; fi
[ -f jobs.json ] || { echo "jobs.json 不是普通文件" >&2; exit 1; }
cat jobs.json`;
const read = spawnSync(SSH_BIN, [...common, '-p', PORT, target, readJobs], { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', maxBuffer: 64 << 20, env: sshEnv() });
const preflight = checkJobs(read, process.argv.includes('--force'));
if (!preflight.ok) fail(preflight.message + '\n确认要继续时加 --force');
if (preflight.message) console.warn(preflight.message);

// ---------------------------------------------------------------- 2. 传到 incoming
console.log('== 上传到', target, '~/vps-console.incoming');
// 清单里带子目录的（platform/x.js）按目录分批传、保留目录结构；远端切换时按相对路径落到 ~/vps-console/ 下
const SUBDIRS = [...new Set(FILES.filter((f) => f.includes('/')).map((f) => path.posix.dirname(f)))];
ssh('rm -rf ~/vps-console.incoming && mkdir -p ~/vps-console.incoming/web' + SUBDIRS.map((d) => ' ~/vps-console.incoming/' + d).join(''));
run(SCP_BIN, [...common, '-P', PORT, ...FILES.filter((f) => !f.includes('/')).map(uploadFile), `${target}:vps-console.incoming/`]);
for (const d of SUBDIRS) run(SCP_BIN, [...common, '-P', PORT, ...FILES.filter((f) => path.posix.dirname(f) === d).map(uploadFile), `${target}:vps-console.incoming/${d}/`]);
run(SCP_BIN, [...common, '-P', PORT, ...WEB.map(uploadFile), `${target}:vps-console.incoming/web/`]);

// ---------------------------------------------------------------- 3 + 4. 远端核对、备份、切换
console.log('== 核对并切换');
const STAGE = String.raw`
set -euo pipefail
APP=~/vps-console; IN=~/vps-console.incoming; PREV=~/vps-console.prev
cd "$IN"
find . -type f \( -name '*.sh' -o -name '*.js' -o -name '*.html' \) -exec sed -i 's/\r$//' {} +
cat > .sums <<'SUMS_EOF'
${sums}SUMS_EOF
sha256sum --quiet -c .sums || { echo "!! 有文件和本机不一致（多半是没传完整），没有切换"; exit 3; }
rm -f .sums
for f in $(find . -name '*.js' -printf '%P\n'); do node --check "$f" || { echo "!! 语法检查没过：$f，没有切换"; exit 3; }; done
for f in $(find . -name '*.sh' -printf '%P\n'); do bash -n "$f" || { echo "!! 语法检查没过：$f，没有切换"; exit 3; }; done
rm -rf "$PREV"; mkdir -p "$PREV"; : > "$PREV/.new-files"
for f in $(find . -type f -printf '%P\n'); do
  if [ -e "$APP/$f" ]; then mkdir -p "$(dirname "$PREV/$f")"; cp -p "$APP/$f" "$PREV/$f"; else echo "$f" >> "$PREV/.new-files"; fi
done
for f in $(find . -type f -printf '%P\n'); do mkdir -p "$(dirname "$APP/$f")"; mv -f "$IN/$f" "$APP/$f"; done
rm -rf "$IN"
echo "已切换（上一版备份在 ~/vps-console.prev）"
`;
sshScript(STAGE);

// ---------------------------------------------------------------- 5. install.sh + 体检，不行自动退回
console.log('== 运行 install.sh');
const inst = ssh('bash ~/vps-console/install.sh', { tty: true, soft: true });
const HEALTH = healthScript(crypto.createHash('sha256').update(lf('agent.js')).digest('hex'));
const ok = inst === 0 && sshScript(HEALTH, { soft: true }) === 0;
if (!ok) {
  console.error(inst !== 0 ? `\ninstall.sh 失败（退出码 ${inst}），自动退回上一版` : '\nagent 没起来，自动退回上一版');
  sshScript(ROLLBACK, { soft: true });
  if (sshScript(healthScript(), { soft: true }) === 0) fail('这次部署没生效，已退回上一版，服务正常。看上面的报错修好再部署');
  fail('退回上一版后 agent 也没起来，要手动登上 VPS 看：journalctl --user -u vpsc-agent');
}
fs.mkdirSync(path.dirname(DEPLOYED), { recursive: true });
fs.writeFileSync(DEPLOYED, JSON.stringify({ rev: head, at: new Date().toISOString(), dirty: dirtyCode.length > 0 }) + '\n');
console.log('\n部署完成。');
