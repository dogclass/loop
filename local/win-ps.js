'use strict';
// 调系统自带的 Windows PowerShell 5.1（powershell.exe）统一走这里。
// 从 PowerShell 7（pwsh）里启动本程序时，子进程会继承 pwsh 的 PSModulePath，
// 5.1 按它去找模块会加载失败（例如 Get-Acl 报 CouldNotAutoloadMatchingModule）。
// 去掉这个变量后 5.1 会自己用默认模块路径。路径写全，不靠 PATH 查找。
const path = require('path');

const PS_EXE = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

function psEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  for (const k of Object.keys(env)) if (k.toLowerCase() === 'psmodulepath') delete env[k];
  return env;
}

module.exports = { PS_EXE, psEnv };
