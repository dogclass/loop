'use strict';
// 在 VPS（Linux）上按提交跑全量 npm test，通过后留记录 ~/.cache/vpsc-fulltest/<提交>.ok，部署时认这个记录。
// 用法：node tools/vps-test.js [提交或分支，默认 HEAD] [--force 有记录也重跑]
// 全量里偶发失败的（机器忙时删临时目录 / 请求超时），把失败的文件单独复跑，复跑通过也算通过并在记录里写明。
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { ROOT, sshOut, scp } = require('./vps-conn.js');

const git = (...a) => execFileSync('git', ['-C', ROOT, ...a], { encoding: 'utf8' }).trim();
const STAMPS = '~/.cache/vpsc-fulltest';

function stamps() {
  const r = sshOut(`ls ${STAMPS} 2>/dev/null || true`);
  if (r.status !== 0) return null;
  return r.stdout.split('\n').map((s) => s.trim().replace(/\.ok$/, '')).filter((s) => /^[0-9a-f]{40}$/.test(s));
}

function runFull(rev = 'HEAD', { force = false } = {}) {
  const sha = git('rev-parse', '--verify', rev + '^{commit}');
  if (!force && (stamps() || []).includes(sha)) {
    console.log(`VPS 全量：${sha.slice(0, 7)} 之前已跑通过，沿用记录`);
    return 0;
  }
  const short = sha.slice(0, 12), ref = 'refs/vpsc-test/' + short;
  const bundle = path.join(os.tmpdir(), `vpsc-fulltest-${short}.bundle`);
  git('update-ref', ref, sha);
  try { execFileSync('git', ['-C', ROOT, 'bundle', 'create', bundle, ref], { stdio: 'ignore' }); }
  finally { git('update-ref', '-d', ref); }
  const remoteBundle = `/tmp/vpsc-fulltest-${short}.bundle`;
  if (scp(bundle, remoteBundle) !== 0) { fs.rmSync(bundle, { force: true }); console.error('VPS 全量：上传代码失败'); return 1; }
  fs.rmSync(bundle, { force: true });
  console.log(`VPS 全量：在 VPS 上跑 ${sha.slice(0, 7)} 的 npm test（约 10–15 分钟，不占本机）`);
  const script = String.raw`
dir=/tmp/vpsc-fulltest-${short}; log=$dir.log
rm -rf "$dir" && git init -q "$dir" && git -C "$dir" fetch -q ${remoteBundle} ${ref} && git -C "$dir" checkout -q FETCH_HEAD || { echo "!! 取代码失败"; exit 2; }
# 脚本本身经 bash -s 从标准输入喂进来：测试进程不能继承它（读标准输入的子进程会卡住或吃掉后面的脚本）
cd "$dir" && timeout 1800 npm test < /dev/null > "$log" 2>&1; code=$?
sum=$(grep -E '^# (tests|pass|fail)' "$log" | tr '\n' ' ')
# 124 = 跑满 30 分钟被 timeout 截停（12-11：一个卡死 4 天、吃满一核的旧测试进程把全量拖到 30 分钟以上）：说清楚，顺带列最吃 CPU 的进程
[ $code -eq 124 ] && { sum="跑满 30 分钟被截停（平常 10–15 分钟），最吃 CPU 的进程见上"; ps -eo pid,etime,pcpu,args --sort=-pcpu | sed -n '2,6p' | cut -c1-150; }
note=""
if [ $code -ne 0 ]; then
  files=$(grep -oE "location: '[^']+\.test\.js" "$log" | sed "s/location: '//" | sort -u)
  if [ -n "$files" ] && grep -q '守卫通过' "$log"; then
    echo "全量 $sum；单独复跑失败的文件："; echo "$files" | sed "s#^$dir/##"
    if timeout 900 node --test $files < /dev/null > "$log.retry" 2>&1; then code=0; note="（全量偶发失败，单文件复跑通过）"
    else grep -E '^not ok|^ +error:|^ +location:' "$log.retry" | head -30; cp "$log.retry" /tmp/vpsc-fulltest-last.retry.log 2>/dev/null; fi
  fi
fi
if [ $code -eq 0 ]; then mkdir -p ${STAMPS} && echo "$sum$note" > ${STAMPS}/${sha}.ok; echo "通过：$sum$note"
else echo "!! 没过：$sum（完整日志留在 VPS /tmp/vpsc-fulltest-last.log，复跑的在 last.retry.log）"; grep -E '^not ok' "$log" | head -20; cp "$log" /tmp/vpsc-fulltest-last.log 2>/dev/null; fi
cd /tmp && rm -rf "$dir" "$log" "$log.retry" ${remoteBundle}
exit $code
`;
  const r = sshOut('bash -s', script);
  process.stdout.write(r.stdout);
  return r.status === 0 ? 0 : 1;
}

module.exports = { runFull, stamps };

if (require.main === module) {
  const args = process.argv.slice(2);
  process.exit(runFull(args.find((a) => !a.startsWith('--')) || 'HEAD', { force: args.includes('--force') }));
}
