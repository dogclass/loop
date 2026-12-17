'use strict';

const OSI = /\b(MIT|Apache|BSD|ISC|GPL|LGPL|AGPL|MPL|Unlicense|0BSD|CC0|EPL|Zlib|Artistic|BlueOak|PSF|Python-2\.0|CC-BY)/i;
const NONOSS = /\b(FSL|Elastic|BUSL|SSPL|Commons Clause|proprietary|SEE LICENSE|CC-BY-(?:NC|ND)|non.?commercial|no.?derivatives)/i;
const licOk = l => !!l && !/^UNLICENSED$/i.test(l) && !NONOSS.test(l) && OSI.test(l);
const XYZ = /^\d+\.\d+\.\d+$/;
const cmpVer = (a, b) => {
  const x = a.split('.').map(Number),
    y = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
};

// 与 skills-scan.js 相同的可疑模式（下载执行、改系统配置、读凭证、外传）
const PATTERNS = [['pipe-to-shell', /(curl|wget)\b[^\n|]{0,200}\|\s*(sudo\s+)?(ba|z)?sh\b/i], ['iex', /\b(Invoke-Expression|iex)\s*[\(\$]|DownloadString\s*\(/i], ['exec-remote', /(exec|eval)\s*\(\s*(await\s+)?(requests\.get|urlopen|urllib|fetch\s*\(|httpx\.get)/i], ['b64-exec', /(b64decode|base64\s+-d|atob)\b[^\n]{0,120}\b(exec|eval|sh\b|bash\b)|\b(exec|eval)\s*\([^\n]{0,60}(b64decode|atob)/i], ['persistence', /(>>?\s*~?\/?[^\s]*\.(bashrc|zshrc|bash_profile|profile)\b)|\bcrontab\s+-|\blaunchctl\s+load|\bsystemctl\s+enable|\breg(\.exe)?\s+add\b|New-ItemProperty[^\n]*HK(CU|LM)|Set-ExecutionPolicy|authorized_keys|\/etc\/(sudoers|hosts)\b/i], ['cookie', /cookies?\.sqlite|cookie-import-browser|Network[\\/]Cookies/i], ['credential-file', /\.aws\/credentials|\.ssh\/id_(rsa|ed25519)|Login Data|\.git-credentials|\.netrc\b|\.pypirc|security\s+find-(generic|internet)-password/i], ['exfil-host', /(discord(app)?\.com\/api\/webhooks|pastebin\.com|webhook\.site|requestbin|pipedream\.net|transfer\.sh|ngrok\.io|interactsh)/i], ['destructive', /\brm\s+-rf\s+(\/|~|\$HOME)(\s|$|")/],
  // 下载命令后面要跟着参数（空白，或数组写法里的引号逗号）：`curl.exe` 这个名字本身、`curl-payload.bin` 这种文件名不算
  ['download-binary', /(curl|wget|Invoke-WebRequest|iwr)(\.exe)?["']?[\s,][^\n]{0,200}\.(exe|msi|dmg|pkg|AppImage|bin)\b/i]];
const SCRIPT_RE = /\.(py|sh|js|mjs|cjs|ts|ps1|bat|cmd|rb|pl|php|go)$/i;
// 整行注释不会被执行，不算命中（按扩展名认注释写法；不知道是什么文件就一行不跳）。`#!` 开头的是解释器声明，照扫。
// 宁可少豁免：`//` 后面要跟空白才算注释（模板串里的 `//usr/bin/curl …` 是路径）；行里有 `#>`、`?>` 的不豁免
// （PowerShell 块注释在这一行结束、PHP 在这一行跳出代码段，后面的会执行）；bat / cmd 的 rem 遇到管道和 & 行为不一，不豁免
const COMMENT = [[/\.(py|sh|rb|pl|ps1)$/i, /^(?!.*#>)\s*#(?!!)/], [/\.(js|mjs|cjs|ts|go|php)$/i, /^(?!.*\?>)\s*\/\/(\s|$)/]];
function scanText(text, file = '') {
  const hits = [];
  const comment = COMMENT.find(([ext]) => ext.test(file))?.[1];
  text.split(/\r?\n/).forEach((ln, i) => {
    if (comment?.test(ln)) return;
    for (const [p, re] of PATTERNS) if (re.test(ln)) hits.push({
      p,
      line: i + 1,
      text: ln.trim().slice(0, 160)
    });
  });
  return hits;
}
function licenseType(t) {
  const h = t.slice(0, 3000);
  if (/non.?commercial|no.?derivatives/i.test(h)) return 'restricted';
  const m = [[/Apache License[\s\S]{0,80}Version 2\.0/i, 'Apache-2.0'], [/\bMIT License\b|Permission is hereby granted, free of charge/i, 'MIT'], [/GNU AFFERO GENERAL PUBLIC LICENSE/i, 'AGPL-3.0'], [/GNU LESSER GENERAL PUBLIC LICENSE/i, 'LGPL'], [/GNU GENERAL PUBLIC LICENSE/i, 'GPL'], [/Mozilla Public License/i, 'MPL-2.0'], [/Redistribution and use in source and binary forms/i, 'BSD'], [/Permission to use, copy, modify, and\/or distribute/i, 'ISC'], [/Creative Commons Attribution/i, 'CC-BY'], [/This is free and unencumbered software/i, 'Unlicense'], [/Business Source License/i, 'BUSL'], [/Functional Source License/i, 'FSL'], [/Elastic License/i, 'Elastic']];
  for (const [re, id] of m) if (re.test(h)) return id;
  return /all rights reserved|proprietary/i.test(h) ? 'proprietary' : 'unknown';
}
function frontmatter(text) {
  const m = text.match(/^﻿?---\r?\n([\s\S]*?)\r?\n---/);
  const out = {};
  if (!m) return out;
  const lines = m[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const kv = lines[i].match(/^(name|description|license):\s*(.*)$/);
    if (!kv) continue;
    let v = kv[2].trim();
    if (/^[>|][-+]?$/.test(v)) {
      const b = [];
      while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1])) b.push(lines[++i].trim());
      v = b.join(' ');
    }
    out[kv[1]] = v.replace(/^["']|["']$/g, '').slice(0, 400);
  }
  return out;
}
module.exports = {
  licOk,
  cmpVer,
  scanText,
  SCRIPT_RE,
  licenseType,
  frontmatter
};
