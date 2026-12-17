'use strict';
// 收尾自查：当前改动（含未跟踪的新文件）里长得像凭据的新增内容（像邮箱 / 令牌 / 密钥）。
// 用法：node tools/check-private-diff.js [基准，默认 HEAD] [--strict]。列出文件和行号（不打印内容）。
// 12-06 起这类命中不再让整单作废：补丁照常交，控制面在批准前标出这几处请人核对（只有当单凭据原文才整单作废，
// 那要用执行者的登录材料比对，只在工作流里做）。少一些待核对：测试假数据在运行时拼出来，
// 例如 'fixture' + '@' + 'example.invalid'、'sk' + '-' + 'x'.repeat(20)。--strict 时有命中退出码 1（给自己的提交前检查用）。
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { privateOutput, patchAdded } = require('../remote/flow-private-output.js');

const ROOT = path.resolve(__dirname, '..');
const git = (...a) => execFileSync('git', ['-C', ROOT, ...a], { encoding: 'utf8', maxBuffer: 256 << 20 });
const args = process.argv.slice(2);
const strict = args.includes('--strict');
const base = args.find((a) => !a.startsWith('--')) || 'HEAD';

const added = patchAdded(git('diff', '--binary', base, '--'));
for (const f of git('ls-files', '--others', '--exclude-standard', '-z').split('\0').filter(Boolean)) {
  let text;
  try { text = fs.readFileSync(path.join(ROOT, f), 'utf8'); } catch { continue; }
  if (text.includes('\0')) continue; // 二进制不按样式看
  text.split('\n').forEach((l, i) => added.push({ file: f, line: i + 1, text: l }));
}
const hits = added.filter((a) => privateOutput(a.text) || privateOutput(a.file));
for (const h of hits) console.log(`${h.file}:${h.line}`);
if (hits.length) {
  console.log(`\n${hits.length} 处新增内容长得像邮箱 / 令牌 / 密钥：不会作废，合并前会被标出来请人核对。测试假数据可改成运行时拼接。`);
  if (strict) process.exit(1);
} else console.log('没有长得像凭据的新增内容');
