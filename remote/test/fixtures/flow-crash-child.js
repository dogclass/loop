'use strict';
// 测试用：当「重启前的旧服务」。派一张写单给假执行者，等它改了一半，存盘，然后 SIGKILL 自己（不走正常停服务的收尾）。
// 用法：node flow-crash-child.js <HOME> <CONF_DIR> <仓库目录>；成功时往 stdout 打一行 JSON：{ id, tmp, pid }
const fs = require('fs');
const path = require('path');
const { waitFor } = require('../helpers/wait-for.js');
const [home, conf, repo] = process.argv.slice(2);
(async () => {
  const f = require('../../flow.js')({ HOME: home, CONF_DIR: conf, getAi: null }, { noTimers: true, offlineExecutors: true });
  const [code, job] = await f.handle('/flow/jobs', 'POST', new URLSearchParams(), () => ({ executor: 'cursor', mode: 'write', cwd: repo, prompt: '测试', verify: 'true' }), 'console');
  if (code !== 200) throw new Error('派单失败：' + job.error);
  let j;
  for (const until = Date.now() + 20e3; Date.now() < until; await new Promise((r) => setTimeout(r, 50))) {
    j = f._t.jobs().find((x) => x.id === job.id);
    if (j.status === 'running' && j.pid && j.wt && fs.existsSync(path.join(j.wt, 'b.txt'))) break;
  }
  if (!(j.pid && fs.existsSync(path.join(j.wt, 'b.txt')))) throw new Error('假执行者没开跑：' + j.log);
  // 再留一个「逃出来的执行者」：独立进程组、工作目录在副本里、每 0.1 秒往 a.txt 追加一行。
  // 沙箱里的执行者会随旧服务一起死（--die-with-parent），这个不会 —— 用来验证重启后「先停掉它，再存补丁」的顺序。
  const { spawn } = require('child_process');
  const orphan = spawn('bash', ['-c', 'for i in $(seq 1 30); do echo line$i >> a.txt; sleep 0.1; done; sleep 300'], { cwd: j.wt, detached: true, stdio: 'ignore' });
  orphan.unref();
  await waitFor(() => {
    try { return (fs.readFileSync(path.join(j.wt, 'a.txt'), 'utf8').match(/^line\d+$/gm) || []).length >= 5; }
    catch { return false; }
  }, { timeout: 10000, step: 20, message: '等待逃逸执行者写出至少 5 行超时' });
  f._t.saveNow();
  fs.writeSync(1, JSON.stringify({ id: j.id, tmp: j.tmp, pid: j.pid, orphan: orphan.pid }) + '\n');
  process.kill(process.pid, 'SIGKILL');
})().catch((e) => { console.error(e.message); process.exit(1); });
