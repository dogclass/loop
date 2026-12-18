'use strict';
// 维护考卷时对受信任的开发仓库跑参考测试。线上收到的补丁只能交给 exam-room 的断网沙箱。
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const exam = require('../../remote/exam-room.js');

const { candidates } = exam;
async function trusted(cwd, args, opts) {
  // 部分测试容器中 Node 的 stdout 管道会丢 TAP，显式写专用文件。
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vpsc-tap-'));
  const file = path.join(tmp, 'result.tap');
  try {
    const { code } = await exam.run(process.execPath, ['--test-reporter-destination=' + file, ...args], cwd, opts);
    return { code, out: await fs.readFile(file, 'utf8') };
  } finally { await fs.rm(tmp, { recursive: true, force: true, maxRetries: 3 }); }
}

async function checkCurrent(repo, q) {
  for (let i = 1; i <= 3; i++) {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'vpsc-check-'));
    try {
      await exam.exportTree(repo, 'HEAD', cwd);
      const results = await exam.check(cwd, q, trusted);
      const failed = Object.keys(results).filter(k => results[k] !== 'pass');
      if (failed.length) throw Error(failed.join('、') + ' 没过');
      console.log(q.commit, 'HEAD 试跑 ' + i + '/3', Object.keys(results).length + ' 条通过（不收题）');
    } finally { await fs.rm(cwd, { recursive: true, force: true, maxRetries: 3 }); }
  }
}
async function main(args) {
  if (process.platform !== 'linux') throw Error('正式筛题要在 Linux 上运行');
  const current = args.includes('--check-current');
  const repo = path.resolve(args.find(s => !s.startsWith('--')) || path.join(__dirname, '../..'));
  const list = exam.questions(__dirname);
  const accepted = [];
  for (const commit of candidates) {
    const q = list.find(row => row.commit === commit);
    if (!q) {
      if (current) continue;
      let missing = false;
      try { await exam.run('git', ['rev-parse', '--verify', commit + '^'], repo); } catch { missing = true; }
      const why = commit === '0eb2ad9' ? '历史试考只过一半，原题和断言未核清' : '未核准接口和输出原文';
      console.log(commit, '不收', missing ? '缺提交或父提交，' + why : why);
      continue;
    }
    try {
      if (current) { await checkCurrent(repo, q); continue; }
      const r = await exam.screen(repo, q, { launch: trusted, progress: console.log });
      console.log(commit, '收', r.level, '三遍一致，修复', q.f2p.length, '条，保持', q.p2p.length, '条');
      accepted.push(r);
    } catch (e) {
      console.log(commit, current ? 'HEAD 校验失败' : '不收', e.message);
      if (current) process.exitCode = 1;
    }
  }
  if (!current) {
    console.log('收题', accepted.length, '/', candidates.length);
    if (accepted.length < 8 || new Set(accepted.map(q => q.level)).size < 3) process.exitCode = 1;
  }
}
if (require.main === module) main(process.argv.slice(2)).catch(e => { console.error(e.message); process.exitCode = 1; });
module.exports = { trusted, candidates };
