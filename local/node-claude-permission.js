'use strict';
const fs = require('fs');
const path = require('path');
const { inside } = require('../remote/platform/paths.js');

// acceptEdits 自身也会放行部分文件系统命令。PreToolUse 再按本机项目原文核对 Bash。
function permit(root, verify, event) {
  if (event.tool_name !== 'Bash' || !inside(event.cwd, root)) return false;
  const cmd = event.tool_input?.command;
  if (verify.includes(cmd)) return true;
  const match = /^git (?:status|diff)((?: [\w.\-/]+)*)$/u.exec(cmd);
  if (!match) return false;
  // 只放行展示状态/差异的参数，排除外部驱动、写文件选项、shell 运算和仓库外路径。
  const flags = new Set(['--','--short','-s','--branch','-b','-sb','--porcelain','--stat','--name-only','--name-status',
    '--cached','--staged','--check','--numstat','--color','--no-color','--no-ext-diff','--no-textconv','-U0']);
  return match[1].trim().split(/ +/).filter(Boolean).every(arg => arg.startsWith('-') ? flags.has(arg) :
    !path.isAbsolute(arg) && inside(path.resolve(event.cwd, arg), root));
}
function check(root, encoded) {
  try {
    const verify = JSON.parse(Buffer.from(encoded, 'base64'));
    if (!permit(root, verify, JSON.parse(fs.readFileSync(0, 'utf8')))) throw Error();
  } catch { fs.writeSync(2, '本机项目没有允许这条命令'); process.exitCode = 2; }
}
function claudeSettings(cwd, verify, isolated) {
  const list = Buffer.from(JSON.stringify(verify)).toString('base64');
  let args = [__filename, cwd, list];
  if (isolated) {
    // 控制台源码可能在拒绝盘。随参数交付已批准的钩子逻辑，既无需开放仓库，
    // 也不会从执行者可写的副本里加载钩子。项目数据只作为独立 argv。
    const paths = fs.readFileSync(require.resolve('../remote/platform/paths.js'), 'utf8');
    const hook = "const fs=require('node:fs'),path=require('node:path');" +
      "const {inside}=(()=>{const module={exports:{}};\n" + paths + "\nreturn module.exports;})();\n" +
      permit.toString() + '\n' + check.toString() + '\ncheck(process.argv[1],process.argv[2]);';
    args = ['-e', hook, '--', cwd, list];
  }
  return JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: process.execPath, args, onFailure: 'block' }] }] } });
}
if (require.main === module) check(process.argv[2], process.argv[3]);
module.exports = { permit, claudeSettings };
