'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { policy, params } = require('../tools-policy.js');
const { blocklist } = require('./seeds.json');

function render() {
  const lines = ['# 工具目录收录标准', '', '标准版本 ' + policy.version];
  for (const [group, name] of Object.entries({ hard: '收录前要过哪些检查', channel: '条目会进哪个渠道', anomaly: '出现异常时怎么处理' })) {
    lines.push('', '## ' + name, '', '| 编号 | 项目 | 说明 |', '| --- | --- | --- |');
    for (const r of policy.rules.filter(r => r.group === group)) {
      const description = r.text.replace(/\{(\w+)\}/g, (_, key) =>
        ['proIssueResolveRate', 'downloadsDropRatio'].includes(key) ? (params[key] * 100) + '%' : params[key]);
      lines.push('| ' + [r.id, [r.level, r.title].filter(Boolean).join(' · '), description].join(' | ') + ' |');
    }
  }
  lines.push('', '## 不收名单', '', '| 仓库、包或服务 | 原因 |', '| --- | --- |');
  for (const [key, reason] of Object.entries(blocklist)) lines.push('| ' + key + ' | ' + reason.replaceAll('|', '\\|') + ' |');
  return lines.join('\n') + '\n';
}
function writeOrCheck(file, check) {
  if (check) return fs.existsSync(file) && fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n') === render();
  fs.writeFileSync(file, render());
  return true;
}
if (require.main === module && !writeOrCheck(path.join(__dirname, '../../docs/catalog-policy.md'), process.argv.includes('--check'))) {
  console.error('收录标准文档需要重新生成');
  process.exitCode = 1;
}
module.exports = { render, writeOrCheck };
