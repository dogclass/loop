'use strict';
// 对话里「加 Claude 命令白名单」（docs/acceptance/allow-list.md）：规则判定、目标文件校验、合并写入。
// /flow/allow 写入要先验窗口签名。Flow 单和 Code 权限卡共用下面的风险表。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { writeJson } = require('./jsonfile.js');
const { isPrivatePath } = require('./actions.js');
const { CODE_SETTINGS, SETTINGS_RISK, mergeBlock } = require('./flow-view.js');
const { APPROVAL_COMMAND_MAX } = require('./node-proto.js');

const MAX_RULES = 50;
const RULE_RE = /^(?:[A-Z][A-Za-z]{1,40}|mcp__[\w-]{1,80}(?:__[\w-]{1,80})?)(?:\((.{1,400})\))?$/s;
const WIDE_TOOLS = new Set(['Bash', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'WebFetch', 'Read']);
const DANGER_BASH = [
  [/\bsudo\b|\bsu\s/, '用 sudo / su 提权'],
  [/\brm\s+-[a-zA-Z]*[rR]/, '递归删除'],
  [/\b(curl|wget)\b[^|]*\|\s*(ba|z)?sh\b/, '下载后直接执行'],
  [/\bchmod\s+(-[a-zA-Z]+\s+)*0?777\b/, '改成所有人可写'],
  [/\b(dd|mkfs(\.\w+)?)\b/, '写磁盘'],
  [/\b(ssh|scp|sftp)\b/, '连其他机器'],
];
const ANY_CMD = /^\s*(bash|sh|zsh|dash|python\d?(\.\d+)?|node|perl|ruby|env|xargs|eval|exec|nohup|timeout|nice|watch|tmux|screen)\b/;
const SECRET_PATH = /(^|[\s(/~])(\.ssh|\.config\/vpsc|\.gnupg)(\/|\)|$)|\/home\/[^/]+\/(\.ssh|\.config\/vpsc)/;

// 这些改动不自动应用，等用户批准
const PROTECTED = [
  '.vpsc', 'remote/redlines.js',
  'local/node-agent.js', 'local/node-apply.js', 'local/node-approval.js', 'local/node-code-session.js', 'local/node-config.js', 'local/node-console.js',
  'local/win-box', 'local/linux-box.js', 'local/node-cli.js', 'tools/worker', 'remote/flow-relay.js', 'local/node-executor.js', 'local/node-work.js', 'local/node-claude-permission.js', 'local/public/local-node.js', 'remote/node-output.js',
  'local/window-sign.js', 'remote/window-proof.js', 'local/caller-auth.js', 'local/browser-proxy.js', 'local/host-keys.js', 'local/public/hostkey.js',
  'remote/plugins', 'remote/plugins.js', 'remote/plugin-manifest.js', 'remote/release-manifest.js', 'remote/plugin-release.json',
  'remote/plugin-sandbox.js', 'remote/plugin-channel.js', 'local/public/plugins.js', 'tools/publish-plugin.js',
  'remote/mail-signal.js', 'tools/plugins/loop.mail-signal',
  'local/server.js', 'local/setup.js', 'local/update.js', 'local/public/wizard.js', 'local/public/flow.js', 'local/public/route.js',
  'remote/agent.js', 'remote/gate.js', 'remote/ai.js', 'remote/ops.js', 'remote/workbench.js',
  'remote/feishu-app.js', 'remote/feishu-frame.js', 'remote/ws-client.js', 'remote/flow-chat.js', 'remote/code-session.js', 'remote/code-driver.js', 'remote/code-view.js', 'remote/code-fork.js', 'remote/code-perm-mcp.js', 'remote/code-codex.js', 'local/public/app.js',
  'remote/flow.js', 'remote/flow-allow.js', 'remote/acp-policy.js', 'remote/flow-solo.js', 'remote/phone-tiers.js', 'remote/actions.js', 'remote/tools.js', 'remote/tools-toml.js', 'remote/tools-catalog.js', 'remote/tools-catalog.json', 'remote/tools-catalog-data.json', 'remote/tools-directory.js', 'remote/tools-policy.json', 'remote/tools-policy.js', 'remote/tools-overrides.js', 'remote/tools-own.js', 'remote/tools-nominate.js', 'remote/tools-icons.js', 'remote/tools-control.js', 'remote/tools-taxonomy.js', 'remote/tools-score.js', 'remote/tools-quarantine.js', 'remote/tools-refresh', 'remote/flow-view.js', 'remote/flow-file.js', 'remote/flow-private-output.js', 'remote/flow-recovery.js', 'remote/node-protection.js', 'remote/sandbox.js', 'remote/flow-nodes.js', 'remote/node-proto.js', 'remote/platform', 'remote/flow-idle-auto.js', 'remote/flow-pipe.js', 'remote/flow-mcp.js', 'remote/setup', 'remote/install.sh', 'remote/harden.sh',
  'product/window/src/main.rs', 'product/installer.nsi', 'product/update-pubkey.pem', 'tools/build-product.js', 'tools/publish-update.js',
];
const PROTECTED_NAME = /(^|\/)(auth(?:entication|orization)?|login|gate|tokens?|setup|harden|install|update|askpass)([./_-]|$)/i;
const RISKY = [
  [/(^|\/)\.env($|\.)|secret|credential|password|token|\.pem$|\.key$|id_rsa|id_ed25519|(^|\/)\.ssh\//i, '动了密钥 / 凭证类文件'],
  [/(^|\/)(package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|requirements[^/]*\.txt|pyproject\.toml|Cargo\.(toml|lock)|go\.(mod|sum)|Gemfile(\.lock)?|composer\.(json|lock))$/i, '改了依赖清单'],
  [/(^|\/)(\.github|\.gitlab-ci\.yml|Dockerfile|docker-compose[^/]*|\.husky|\.gitignore)($|\/)|(^|\/)(deploy|install|release|publish)[^/]*$|\.(sh|bat|ps1|service)$/i, '改了部署 / 脚本 / CI 配置'],
  [CODE_SETTINGS, SETTINGS_RISK],
];

function mergeFileRisks(files, { protectedPaths = [], platformName = process.platform, block = mergeBlock(files), locked = [], hidePaths = false } = {}) {
  const why = [];
  const paths = files.flatMap(f => [f.from, f.path].filter(Boolean));
  const key = p => {
    const s = p.replace(/\\/g, '/').replace(/\/+$/, '');
    return platformName === 'win32' ? s.toLowerCase() : s;
  };
  function report(label, hits) {
    if (hits.length) why.push(hidePaths ? label : label + '：' + hits.slice(0, 3).join('、'));
  }
  if (locked.length) why.push('改了锁定的验收文件' + (hidePaths ? '' : '：' + locked.join('、')));
  for (const [re, label] of RISKY) report(label, paths.filter(p => re.test(key(p))));
  if (block && !why.some(item => item.startsWith(block))) why.push(block);
  // 配置只追加仓库相对路径，不能移除内置保护。
  const extra = Array.isArray(protectedPaths) ? protectedPaths : [];
  const protectedKeys = [...PROTECTED, ...extra].filter(p => typeof p === 'string' && p).map(key);
  report('改了受保护的文件', paths.filter(p => {
    const name = key(p);
    return PROTECTED_NAME.test(name) || protectedKeys.some(s => name === s || name.startsWith(s + '/'));
  }));
  return why;
}
const SUDO_FIREWALL = /\b(?:sudo|sudoers|iptables|ip6tables|nft|ufw|firewall-cmd)\b/;
const PATCH_SUDO_FIREWALL = new RegExp('^(?:[+ -].*)?' + SUDO_FIREWALL.source, 'm');

// Code 手机卡的「允许一次」。不改变 Flow 的风险表、Claude 白名单、文件引用和会话授权。
// 只看卡上写明的内容，不展开变量、不执行命令，也不猜脚本、包管理器内部会读哪些文件。
const PRIVATE = '涉及密钥、账号或私人设置';
const CONTROL = '涉及回环自己的程序、配对或设置';
const SYSTEM = '这条命令要改系统设置或使用管理员权限';
const HIDDEN = '这条命令要运行下载或看不清的内容';
const REMOTE = '这条命令要连别的机器';
const WIDE_DELETE = '没法确认递归删除的都是这个工作文件夹里的子目录';
const PARTIAL = '手机上看不到完整命令';
const VAR_PARTIAL = '命令里有变量，手机上看不全';
const ANCESTOR_SCOPE = '范围里包含受保护目录';
// C0/C1 控制符（含 PowerShell 当空白的 U+0085）、行/段分隔符 U+2028/U+2029、BOM U+FEFF、
// 词连接符 U+2060、零宽/方向控制与其他不可见格式字符（Unicode Cf 及常见不可见填充符）。
const INCOMPLETE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u034f\u115f\u1160\u17b4\u17b5\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\u3164\ufeff\uffa0\p{Cf}]|已打码|已截断|中间省略|\[(?:truncated|redacted)\]/iu;
const APP_ROOT_RAW = path.resolve(__dirname, '..');
const PHONE_CONTROL = [
  ...PROTECTED,
  'remote/flow-allow.js', 'remote/phone-tiers.js', 'remote/phone-relay.js', 'remote/phone-push.js',
  'local/phone-channel.js', 'local/phone-access.js', 'local/phone-local.js', 'local/loop-html.js',
  'remote/cloud-account.js', 'remote/features.js', 'cloud/server.js', 'cloud/accounts.js', 'cloud/relay.js', 'cloud/push.js',
  'cloud/web/m.js', 'cloud/web/m.css', 'cloud/web/m-channel.js', 'cloud/web/m-loader.js', 'cloud/web/m-media.js',
  'cloud/web/m-push.js', 'cloud/web/m.html', 'cloud/web/m.webmanifest', 'cloud/web/sw.js', 'product/mobile',
  'local/public/loop/loop-pages.js', 'local/public/loop/loop-phone.js', 'local/public/loop/loop-phone.css',
  'local/public/loop/loop-code.js', 'local/public/loop/qr.js', 'local/github-connect.js', 'local/public/loop/loop-github.js',
];
const PHONE_PATH_RULES = [
  [1, INCOMPLETE, '手机上看不到完整文件名'],
  [2, /(?:^|[\s/=:(<@])(?:\.(?:ssh|gnupg|aws|azure|kube|git|git-credentials|npmrc|gemini|agy-homes|claude\.json|(?:claude|codex)(?:-[\w-]+)?)|\.docker\/config\.json|\.config\/(?:gcloud|gh\/hosts\.yml))(?=$|[\s/);|&<>*?])/, PRIVATE],
  [2, /(?:^|[\s/=:(<@])\.(?:gitconfig|password-store|antigravity|config\/opencode|local\/share\/(?:keyrings|opencode\/auth\.json))(?=$|[\s/);|&<>*?])/, PRIVATE],
  [2, /(?:^|[\s/=:(<@])(?:system32\/config\/(?:sam|security|system)|etc\/(?:g?shadow|sudoers))\b/, PRIVATE],
  [2, /(?:chrome(?: sxs)?|chromium|edge(?: beta| dev| sxs)?|bravesoftware|brave-browser|vivaldi)\/user data\b|(?:mozilla\/)?firefox\/profiles\b|opera software\/opera\b|(?:^|\/)\.(?:mozilla|config\/(?:google-chrome|chromium|microsoft-edge|brave(?:software)?))\b|microsoft\/(?:credentials|vault|protect)\b|library\/(?:application support\/(?:google\/chrome|microsoft edge|firefox)|safari)\b/, PRIVATE],
  [3, /(?:^|[\s/=:(])(?:start menu\/programs\/startup|shell:(?:common )?startup|\.config\/autostart|etc\/rc\.local)(?=$|[\s/);|&<>])/, '涉及系统启动项'],
  [7, /(?:^|[\s/=:(])(?:\.config\/vpsc|\.vpsc(?:-node)?|\.state|vpscloop|vpsconsole|phone-push\.json|relay-keys\.json|relay-rp_[\w-]+-(?:seen|receipts)\.log)(?=$|[\s/);|&<>])|\bvpsc_(?:conf_dir|node_dir|data(?:_dir)?)\b/, CONTROL],
  [7, /(?:^|\/)(?:local|remote)\/phone-[\w-]*[*?]|(?:^|\/)cloud\/web\/m[-.\w]*[*?]/, CONTROL],
];
// 文件卡要确定是单个普通文件。命令里明写 node.exe 等可执行程序名本身不构成拦截理由。
const PHONE_FILE_RULES = [
  [1, /[*?]/, '没法确认这一步只涉及一个文件'],
  [3, /(?:^|\/)desktop\.ini$|\.(?:exe|dll|com|scr|msi|msp|msix|msixbundle|appx|appxbundle|appinstaller|application)$/, '这类文件可以运行程序或改动系统设置'],
  [3, /\.(?:hta|wsf|jse|vbe|reg|lnk|url|scf|pif|cpl|inf|chm|library-ms|searchconnector-ms|settingcontent-ms|appref-ms)$/, '这类文件可以运行程序或改动系统设置'],
];
const PHONE_COMMAND_RULES = [
  [1, INCOMPLETE, PARTIAL],
  [2, /\b(?:cmdkey|vaultcmd|ssh-(?:keygen|add)|(?:get|set|new|remove)-storedcredential)\b|(?:^|\s)--?(?:password|token|secret|api[-_]?key)\b/, PRIVATE],
  [3, SUDO_FIREWALL, SYSTEM],
  [3, /\b(?:su|runas|doas|pkexec|sudoedit|gsudo|firewalld|firewall|advfirewall|[a-z-]*netfirewall[a-z]*|(?:set|add|remove)-mppreference)\b/, SYSTEM],
  [3, /\b(?:(?:dangerously[-_]?)?disable[-_]?sandbox|no-sandbox|dangerously-bypass-approvals-and-sandbox)\b/, '这条命令要关闭安全隔离'],
  [3, /\b(?:set-executionpolicy|(?:enable|disable)-psremoting|set-wsmanquickconfig|winrm\s+quickconfig)\b/, SYSTEM],
  [3, /\breg(?:edit)?\s+(?:add|delete|import|restore|load|unload|copy)\b/, SYSTEM],
  [3, /\b(?:sc|(?:new|set|remove|start|stop|restart|suspend|resume)-service|schtasks|[a-z]+-scheduledtask\w*|crontab|bcdedit|bcdboot)\b/, SYSTEM],
  [3, /\bnet1?\s+(?:users?|localgroup|group|accounts|start|stop)\b|\b(?:(?:user|group)(?:add|mod|del)|(?:add|del)(?:user|group)|(?:add|new|set|remove|enable|disable|rename)-local(?:user|group)\w*|passwd|gpasswd)\b/, SYSTEM],
  [3, /\b(?:shutdown|reboot|poweroff|halt|restart-computer|stop-computer)\b/, SYSTEM],
  [4, /\b(?:dd|mkfs(?:\.\w+)?|diskpart|(?:clear|initialize)-disk|format-volume|(?:new|remove|resize)-partition)\b|(?:^|[;&|\n(])\s*(?:[\w.:/-]*\/)?format(?=\s|$)|\bformat\s+(?:[a-z]:|\/(?:fs|q|v)\b)/, '这条命令会写磁盘或改分区'],
  [5, /(?:^|\s)[-/](?:enc|encodedcommand|ec)\b/, HIDDEN],
  [5, /\|\s*(?:&\s*)?(?:[\w.:/-]+\/)?(?:(?:sh|bash|dash|zsh|ksh|fish|iex|invoke-expression|powershell|pwsh|cmd)\b|(?:python[\d.]*|node|perl|ruby|php|lua)(?:\s+-[a-z0-9]+){0,6}\s*(?:$|[;&|\n]|-(?=$|[\s;&|\n])|\/(?:dev\/(?:stdin|fd\/0)|proc\/self\/fd\/0)\b))/, HIDDEN],
  [5, /(?:^|[\s;&|(])(?:\.|source|sh|bash|zsh|dash|ksh|fish|python[\d.]*|node|perl|ruby|php)\s+(?:-[a-z]+\s+){0,4}(?:(?:<\s*){0,3}[$<]\(|<<<\s*\$\()\s*(?:curl|wget|base64)\b/, HIDDEN],
  [6, /\b(?:ssh(?:-copy-id|-keyscan)?|scp|sftp|plink|pscp|psftp|enter-pssession|new-pssession|etsn|nsn|nc|ncat|netcat|socat|telnet|ftp|tftp)\b(?!:\/\/|-\w)|\/dev\/(?:tcp|udp)\/|(?:^|[\s;|&(<>,'"=:@])(?:smb|cifs):\/\//, REMOTE],
  [6, /\bnet1?\s+(?:use|view)\b|\b(?:new|get|remove)-smbmapping\b/, REMOTE],
];
const LOOP_PROC_RE = /(?:\b(?:loop(?:-[\w*?-]*)?|vpsc(?:-[\w*?-]*)?|vps-console|vpscloop|node)\b|\b(?:loop|vpsc|node)[\w-]*[*?]|回环)/;
const REG_PREFIX_RE = /(?:hk(?:lm|cu|cr|u|cc):|hkey_|registry::)/;
const REG_MUTATE_CMD_RE = /\b(?:(?:set|new|remove|clear|rename|copy|move)-item\w*|si|sp|ni|ri|rm|del|erase|rd|rmdir|rp|cli|clp|rni|rnp|cpi|cpp|mi|mp)\b/;
const REG_PIPE_MUTATE_RE = /\|\s*(?:(?:set|new|remove|clear|rename)-item\w*|si|sp|ni|ri|rm|del|erase|rd|rmdir|rp)\b/;
const DL_TRIG_RE = /\b(?:curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod|downloadstring|downloadfile|base64\s+-{1,2}d\w*|frombase64string)\b/;
const DL_EXEC_TAIL_RE = /(?:[\s/;({=&|](?:iex|invoke-expression|sh|bash|zsh|pwsh|powershell|start-process)(?=\s|$|[(){}<>;|&])|[;&|\n]\s*(?:\.?\/|\S+\.exe\b))/;
const DL_SRC_RE = /\b(?:curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod|downloadfile)\b/;
const DL_RUN_TAIL_RE = /(?:[;\n]\s*&\s*|[;&\n]\s*(?:\.\s+|(?:source|node|perl|python[\d.]*|ruby|php|cmd|start|cscript|wscript)\b))/;
const IEX_TRIG_RE = /\b(?:iex|invoke-expression|eval)\b/;
const IEX_DL_RE = /\b(?:curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod|downloadstring|frombase64string|base64)\b/;
const FIND_RM_RE = /\b(?:rm|unlink|rmdir|shred|truncate)\b/;
const XARGS_RM_RE = /\b(?:rm|unlink|rmdir|shred)\b/;
const PS_PROC_RE = /\b(?:get-process|gps|ps|pgrep)\b/;
const KILL_PROC_RE = /\b(?:kill|pkill|stop-process|spps|taskkill|tskill|terminate)\b/;
const KILL_DIRECT_RE = /\b(?:kill|pkill|killall|taskkill|stop-process|spps|tskill|terminate)\b/;
const WMIC_PROC_RE = /\b(?:node|loop|vpsc|vps-console|vpscloop)[\w*?-]*/;
const PUBLISH_REASON = '这条命令要对外发布';
const KILL_LOOP_REASON = '这条命令要结束回环自己的进程';

// 线性顺序匹配链：等价于 re1[\s\S]*re2...，每次从最早命中处往后扫，彻底消除多项式/三次方正则回溯。
function matchChain(str, ...res) {
  let pos = 0;
  for (const re of res) {
    const m = re.exec(pos ? str.slice(pos) : str);
    if (!m) return false;
    pos += m.index + m[0].length;
  }
  return true;
}

// 按 ; & \n 切管道、再按 | 切单段，以 O(N) 线性时间执行全部命令规则表（保持 1–7 类优先级不变）。
function checkPhoneCommandRules(normalized) {
  // L1：合并跨行管道续写（| + 换行、换行 + |）与 bash |& 管道，再切段与切管道。
  const joined = normalized
    .replace(/(?<!\|)\|&/g, '| ')
    .replace(/(?<!\|)\|(?!\|)(?:[ \t\r]*\n)+[ \t]*/g, '| ')
    .replace(/(?:[ \t]*\r?\n)+[ \t]*\|(?!\|)/g, ' |');
  for (const [tier, pattern, reason] of PHONE_COMMAND_RULES) {
    if (tier <= 2 && pattern.test(joined)) return reason;
  }
  const pipeLines = joined.split(/[;&\r\n]+/);
  const segParts = joined.split(/([;&|\r\n])/);
  const segs = [];
  for (let i = 0; i < segParts.length; i += 2) {
    const seg = segParts[i];
    if (seg) segs.push({ seg, hasSepAfter: i + 1 < segParts.length });
  }
  // Tier 3：系统设置与提权
  for (const [tier, pattern, reason] of PHONE_COMMAND_RULES) {
    if (tier === 3 && pattern.test(joined)) return reason;
  }
  for (const { seg } of segs) {
    if (matchChain(seg, /\b(?:powershell|pwsh)\b/, /\s[-/](?:ep|ex[a-z]*)[\s:=]+(?:bypass|unrestricted)\b/)) return SYSTEM;
    if (matchChain(seg, /\bregedit\s+/, /\.reg\b/)) return SYSTEM;
    if (matchChain(seg, REG_MUTATE_CMD_RE, REG_PREFIX_RE)) return SYSTEM;
    if (matchChain(seg, /\bsystemctl\b/, /\b(?:enable|disable|mask|unmask|start|stop|restart)\b/)) return SYSTEM;
    if (matchChain(seg, /\bchmod\b/, /\s(?:[0-7]?777|a[+=]rwx)\b/)) return SYSTEM;
  }
  for (const pl of pipeLines) {
    if (pl.includes('|') && matchChain(pl, REG_PREFIX_RE, REG_PIPE_MUTATE_RE)) return SYSTEM;
  }
  // Tier 4：大范围破坏、写磁盘、强推与清忽略文件
  for (const { seg } of segs) {
    if (matchChain(seg, /\bfind\b/, /\s-delete\b/)) return WIDE_DELETE;
    if (matchChain(seg, /\bfind\b/, /\s-(?:exec|execdir|ok|okdir)\b/, FIND_RM_RE)) return WIDE_DELETE;
    if (matchChain(seg, /\brsync\b/, /\s--(?:del(?:ete(?:-[a-z-]+)?)?|remove-source-files)\b/)) return WIDE_DELETE;
    if (matchChain(seg, /\brobocopy\b/, /[/-](?:mir|purge|move?)(?=$|[\s/:;)|&<>])/)) return WIDE_DELETE;
  }
  for (const pl of pipeLines) {
    if (!pl.includes('|')) continue;
    const stages = pl.split('|');
    let sawFind = false;
    let sawListRec = false;
    for (const st of stages) {
      if (sawFind && matchChain(st, /\bxargs\b/, XARGS_RM_RE)) return WIDE_DELETE;
      if (sawListRec && /\b(?:remove-item|ri|rm|del|erase|rd|rmdir)\b/.test(st)) return WIDE_DELETE;
      if (!sawFind && /\bfind\b/.test(st)) sawFind = true;
      if (!sawListRec && matchChain(st, /\b(?:get-childitem|gci|ls|dir)\b/, /\s-(?:re\w*|r)\b/)) sawListRec = true;
    }
  }
  for (const [tier, pattern, reason] of PHONE_COMMAND_RULES) {
    if (tier === 4 && pattern.test(joined)) return reason;
  }
  for (const { seg } of segs) {
    if (matchChain(seg, /\bgit\b/, /\bpush\b/, /\s(?:-[a-z]*[fd][a-z]*\b|--(?:f|fo|for|forc|force|delete|prune|mirror)\b|[+:]\S)/)) {
      return '这条命令会强行覆盖远端的提交';
    }
    const gm = /\bgit\b/.exec(seg);
    if (gm) {
      const tail = seg.slice(gm.index + gm[0].length);
      if (/\bclean\b/.test(tail) && /\s(?:-[a-z]*f|--force\b)/.test(tail) && /\s-[a-z]*x/.test(tail)) {
        return '这条命令会连忽略的文件一起清掉';
      }
    }
  }
  // Tier 5：下载后运行与编码隐藏
  for (const [tier, pattern, reason] of PHONE_COMMAND_RULES) {
    if (tier === 5 && pattern.test(joined)) return reason;
  }
  for (const { seg, hasSepAfter } of segs) {
    if (matchChain(seg, /\b(?:powershell|pwsh)\b/, /\s[-/](?:e|en|enc\w*)\b/)) return HIDDEN;
    if (hasSepAfter && matchChain(seg, /\bcertutil\b/, /[-/](?:decode(?:hex)?|urlcache)\b/)) return HIDDEN;
    if (hasSepAfter && matchChain(seg, /\bbitsadmin\b/, /[-/]transfer\b/)) return HIDDEN;
    if (matchChain(seg, /\bmshta\b/, /https?:\/\//)) return HIDDEN;
    if (matchChain(seg, /\bmsiexec\b/, /[/-](?:i|a|p|package|update)(?:\b|(?=(?:https?|ftps?):\/\/))/, /(?:https?|ftps?):\/\//)) return HIDDEN;
    if (matchChain(seg, /\bregsvr32\b/, /[/-]i[:=\s]+(?:https?|ftps?):\/\//)) return HIDDEN;
    if (matchChain(seg, /\bnpx\b/, /(?:(?<!--registry)(?<!--userconfig)\s|--package=|-p\s*)(?:git\+)?(?:https?|ftps?):\/\//)) return HIDDEN;
  }
  if (matchChain(joined, DL_TRIG_RE, DL_EXEC_TAIL_RE)) return HIDDEN;
  if (matchChain(joined, IEX_TRIG_RE, IEX_DL_RE)) return HIDDEN;
  if (matchChain(joined, DL_SRC_RE, DL_RUN_TAIL_RE)) return HIDDEN;
  // Tier 6：连别的机器与对外发布
  for (const [tier, pattern, reason] of PHONE_COMMAND_RULES) {
    if (tier === 6 && pattern.test(joined)) return reason;
  }
  for (const { seg } of segs) {
    if (matchChain(seg, /\b(?:invoke-command|icm)\b/, /-(?:comp\w*|cn|hostname|session|connectionuri)\b/)) return REMOTE;
    if (matchChain(seg, /\bwinrs\b/, /[-/](?:r|remote)(?:[:=\s]+)\S/)) return REMOTE;
    if (matchChain(seg, /\bwmic\b/, /[/-]node[:=\s]+\S/)) return REMOTE;
    if (matchChain(seg, /\bmstsc\b/, /[/-]v(?:[:=\s]+)\S/)) return REMOTE;
    // h:/path 既可能是盘符，也可能是单字母主机。无法从文字确定是本地时交给电脑。
    if (matchChain(seg, /\brsync\b/, /\s[^\s/;&|]+:/)) return REMOTE;
    const nm = /\b(?:npm|pnpm|yarn)\b/.exec(seg);
    if (nm) {
      const tail = seg.slice(nm.index + nm[0].length);
      // 只有紧跟在 npm 后面的 run（及别名）才是跑脚本；--tag run 之类选项值不能豁免 publish。
      if (!/^\s+(?:run|run-script|rum|urn)\s/.test(tail) && /\s(?:pub(?:l(?:i(?:sh?)?)?)?|unpublish)(?=$|[\s;&|)<>])/.test(tail)) return PUBLISH_REASON;
    }
    if (matchChain(seg, /\bgh\b/, /\srelease\s+create\b/)) return PUBLISH_REASON;
    if (matchChain(seg, /\b(?:docker(?:-compose)?|podman)\b/, /\s(?:--?push\b|push(?=$|[\s;&|)<>])|(?:--output|-o)[\s=]+[^\s;&|\n]*type=registry\b)/)) return PUBLISH_REASON;
    if (matchChain(seg, /\b(?:cargo|poetry)\b/, /\spublish\b/)) return PUBLISH_REASON;
    if (matchChain(seg, /\btwine\b/, /\supload\b/)) return PUBLISH_REASON;
  }
  // Tier 7：结束回环进程
  for (const { seg } of segs) {
    if (matchChain(seg, KILL_DIRECT_RE, LOOP_PROC_RE)) return KILL_LOOP_REASON;
    if (matchChain(seg, /\bwmic\b/, WMIC_PROC_RE, /\b(?:terminate|delete)\b/)) return KILL_LOOP_REASON;
  }
  for (const pl of pipeLines) {
    if (pl.includes('|') && matchChain(pl, PS_PROC_RE, LOOP_PROC_RE, /\|/, KILL_PROC_RE)) return KILL_LOOP_REASON;
  }
  return '';
}

// 按路径段核对，不能用 "./"、"a/../" 或 Windows 的另一种斜杠写法藏起受保护的文件名。
const MAX_FS_CALLS = 512;
const MAX_FS_MS = 300;
const MAX_TOTAL_MS = 300;
const MAX_TEXT_CHECKS = 1536;
const MAX_NEST_DEPTH = 4;
const MAX_SUB_CALLS = 64;
const MAX_BRACE_EXPAND = 64;
const MAX_BRACE_OPENS = 32;
const MAX_CANDIDATE_CWDS = 12;
const GLOB_RE_CACHE = new Map();
const GLOB_RE_CACHE_MAX = 2048;
const PHONE_CONTROL_SEGS = PHONE_CONTROL.map(p => p.split('/'));
// 协议至少两字母，避免 Windows 单字母盘符 G:// 被误当成远程网址跳过文字层。
const URL_RE = /^[a-z][a-z0-9+.-]+:\/\//i;
const CONTAINS_URL_RE = /[a-z][a-z0-9+.-]+:\/\//i;
const KNOWN_REMOTE_URL_RE = /^(?:https?|ftps?|wss?|ssh|sftp|git|git\+https?|git\+ssh|rsync|mailto|data|about|chrome|edge|vscode|cursor|npm|jsr|docker|oci|s3|gs):\/\//i;
const UNC_HOST_SRC = '(?:\\[[0-9a-fA-F:.%]+\\]|\\$(?:\\{[^}\\s/\\\\]+\\}|\\([^)\\r\\n/\\\\]+\\)|[\\p{L}\\p{N}_:][\\p{L}\\p{N}._$%@!#~:;-]*)|%[^%\\s/\\\\]+%|`[^`\\r\\n/\\\\]+`|[\\p{L}\\p{N}_;@!-][\\p{L}\\p{N}._$%@!#~:;-]*)';
// Windows 设备路径（\\?\、\\.\、//?/、//./）与 NT 对象管理器 UNC（\??\UNC\）
const DEVICE_OR_NT_UNC_RE = /^[\\/]{2}[?.](?:[\\/]|$)|^[\\/]\?\?[\\/]unc(?:[\\/]|$)/iu;
// UNC 网络路径：覆盖主机名、WebDAV (@SSL/@80)、MUP (;LanmanRedirector)、变量主机与引号内带空格主机；排除通配/正则元字符开头（\\*.js、\\<foo）。
const UNC_NET_RE = new RegExp(
  `^(?:[\\\\/]{2}${UNC_HOST_SRC}(?:[\\\\/].*|$)|[\\\\/]{2}[\\p{L}\\p{N}_$%;-][^\\r\\n/\\\\*?<>|"+]*[\\\\/].*|\\\\{2,}${UNC_HOST_SRC}(?:[\\\\/].*|$)|(?=[\\\\/]{2,}[^\\\\/])(?=[\\\\/]*\\\\)[\\\\/]{2,}${UNC_HOST_SRC}(?:[\\\\/].*|$))`,
  'u',
);
// 三个以上纯正斜杠加主机与斜杠（如 Get-Content ///host/share/x）：先过受保护目录文字层，再按网络路径拦。
const TRIPLE_SLASH_UNC_RE = new RegExp(`^/{3,}${UNC_HOST_SRC}/`, 'u');
const NT_OBJ_PREFIX_RE = /^[\\/]\?\?[\\/]/;
const PROC_OR_FD_RE = /^(?:\/proc\/(?:self|\d+)\/(?:root|cwd|fd)|\/proc\/cygdrive|\/dev\/fd)(?:\/|$)/i;
const isUrl = p => typeof p === 'string' && URL_RE.test(p);
const isKnownRemoteUrl = p => typeof p === 'string' && KNOWN_REMOTE_URL_RE.test(p);
const hasUrl = p => typeof p === 'string' && p.includes('://') && CONTAINS_URL_RE.test(p);
const isUncOrDevicePath = p => typeof p === 'string' && (DEVICE_OR_NT_UNC_RE.test(p) || UNC_NET_RE.test(p));
const isWinDrivePath = p => typeof p === 'string' && /^[a-z]:[\\/]/i.test(p);
const isDriveRelRoot = p => typeof p === 'string' && /^[\\/](?![\\/])/.test(p);
// 本机绝对路径：本机盘符（C:\... / C:/...）或单斜杠根路径，严格排除 //、\\、\/、/\ 等网络/设备路径。
const isLocalAbsPath = p => typeof p === 'string' && (isWinDrivePath(p) || isDriveRelRoot(p));
const hasDotDotSeg = p => typeof p === 'string' && p.replace(/\\/g, '/').split('/').includes('..');
const SHORT_NAME_SEG_RE = /^[^~@/\\]+~\d+(?:\.[^.]*)?$/;
const hasShortNameSeg = p => typeof p === 'string' && p.includes('~') && p.replace(/\\/g, '/').split('/').some(seg => SHORT_NAME_SEG_RE.test(seg));

function decodePercentSafe(s) {
  if (!s || !s.includes('%')) return { ok: true, value: s };
  try { return { ok: true, value: decodeURIComponent(s) }; }
  catch { return { ok: false, value: s }; }
}
function parseFileUrl(p) {
  if (typeof p !== 'string') return null;
  const m = /^file:\/\/(.*)$/i.exec(p);
  if (!m) {
    const sm = /^file:(?!\/\/)(.+)$/i.exec(p);
    if (!sm) return null;
    const dec = decodePercentSafe(sm[1]);
    if (!dec.ok || dec.value.includes('\0')) return { malformed: true };
    const body = dec.value;
    const winM = /^\/?([a-z]:[\\/].*)$/i.exec(body);
    if (winM) return { localPath: winM[1] };
    if (body.startsWith('/') || body.startsWith('\\')) return { localPath: body };
    return { localPath: body };
  }
  const dec = decodePercentSafe(m[1]);
  if (!dec.ok || dec.value.includes('\0')) return { malformed: true };
  const body = dec.value;
  if (!body) return { localPath: '/' };
  if (/^[\\/]{2}/.test(body)) return { remote: true };
  if (body.startsWith('/')) {
    const winM = /^\/([a-z]:[\\/].*)$/i.exec(body);
    return { localPath: winM ? winM[1] : body };
  }
  const hm = /^([^/?#\\]+)(.*)$/.exec(body);
  if (!hm) return { remote: true };
  const host = hm[1].toLowerCase();
  const rest = hm[2] || '/';
  if (host === 'localhost' || host === '127.0.0.1' || host === '[::1]') {
    const winM = /^\/([a-z]:[\\/].*)$/i.exec(rest);
    return { localPath: winM ? winM[1] : rest };
  }
  if (/^[a-z]:$/i.test(host)) return { localPath: host + (rest.startsWith('/') || rest.startsWith('\\') ? rest : '/' + rest) };
  return { remote: true };
}
function isRemoteUrlScheme(p) {
  if (typeof p !== 'string') return false;
  if (/^(?:smb|cifs):\/\//i.test(p)) return true;
  return Boolean(parseFileUrl(p)?.remote);
}
function stripWinSeg(seg) {
  if (!seg || seg === '.' || seg === '..') return seg;
  const stripped = seg.replace(/:[^/]*$/, '').replace(/[. ]+$/, '');
  return stripped || seg; // 绝不把空格段、点空格段剥成空段
}
const stripWinTrail = p => {
  const s = String(p || '');
  if (!s) return '';
  const norm = s.includes('\\') ? s.replace(/\\/g, '/') : s;
  const hasDrive = /^[a-z]:/i.test(norm);
  const start = hasDrive ? 2 : 0;
  if (!norm.includes(':', start) && !/[. ](?:\/|$)/.test(norm)) return norm;
  const body = (hasDrive ? norm.slice(2) : norm)
    .split('/')
    .map(stripWinSeg)
    .join('/');
  return (hasDrive ? norm.slice(0, 2) : '') + body;
};
// 路径段里含 Windows 非法字符或空格/点空格段，后面又跟着 .. 时，属于跨平台拿不准的怪写法。
function hasWeirdIllegalBeforeDotDot(p) {
  if (typeof p !== 'string' || !p || !p.includes('..')) return false;
  const segs = p.replace(/\\/g, '/').split('/');
  const lastDotDot = segs.lastIndexOf('..');
  if (lastDotDot <= 0) return false;
  for (let i = 0; i < lastDotDot; i++) {
    const seg = segs[i];
    if (!seg) continue;
    if (i === 0 && /^[a-z]:$/i.test(seg)) continue;
    if (/[:<>|"?*]/.test(seg)) return true;
    if (/^[. ]+$/.test(seg) && seg !== '.' && seg !== '..') return true;
  }
  return false;
}
// Windows 上 Git Bash / Cygwin / WSL 盘符写法：/g/...、/cygdrive/g/...、/mnt/g/...、/g:/... -> g:/...
// 只认以正斜杠开头的写法，避免把 Windows 盘符相对路径 \g\... 误当盘符。
function winMountDrivePath(p) {
  if (typeof p !== 'string' || !p.startsWith('/')) return '';
  const norm = p.replace(/\\/g, '/');
  const m = /^\/(?:(?:cygdrive|mnt)\/)?([a-z]):?(?:\/(.*))?$/i.exec(norm);
  if (!m) return '';
  if (!norm.includes(':', 1) && !/^\/(?:cygdrive|mnt)\//i.test(norm) && m[2] === undefined) return '';
  return `${m[1].toLowerCase()}:/${m[2] || ''}`;
}
// Windows 上 G://work/... 按 G:/work/... 归一（避免被当成远程网址跳过文字层与磁盘层）。
function normWinDriveSlashes(p, isWin) {
  if (!isWin || typeof p !== 'string') return p;
  return /^([a-z]:)[\\/]{2,}/i.test(p) ? p.replace(/^([a-z]:)[\\/]+/i, '$1/') : p;
}
// 做任何磁盘调用前确认目标是相对路径、本机盘符或本机绝对路径（排除网址、网络/设备路径、盘符相对路径 C:foo 等）。
function isSafeLocalTarget(p, isWin = false) {
  if (typeof p !== 'string' || !p || p.includes('\0')) return false;
  const target = normWinDriveSlashes(p, isWin);
  if (isUrl(target) || hasUrl(target) || target.includes('://')) return false;
  if (isUncOrDevicePath(target) || NT_OBJ_PREFIX_RE.test(target) || /^[\\/]{2}/.test(target)) return false;
  if (isWinDrivePath(target)) {
    const rest = target.replace(/\\/g, '/').slice(2);
    const clean = stripWinTrail(target).slice(2);
    if (rest.includes(':') || clean.includes(':')) return false;
    if (isWin && (/[<>|"?*]/.test(rest) || /[<>|"?*]/.test(clean))) return false;
    return true;
  }
  if (/^[a-z]:/i.test(target)) return false; // 盘符相对路径如 C:foo
  const slashNorm = target.replace(/\\/g, '/');
  const clean = stripWinTrail(target);
  if (/^\/(?!\/)/.test(slashNorm)) {
    if (slashNorm.includes(':') || clean.includes(':')) return false;
    if (isWin && (/[<>|"?*]/.test(slashNorm) || /[<>|"?*]/.test(clean))) return false;
    return true;
  }
  // 相对路径：中间含冒号（如 HEAD:src/index.js 或 a:b/../x）或 Windows 非法字符时，跳过磁盘层（文字层仍会核对）。
  if (slashNorm.replace(/:[^/]*$/, '').includes(':') || clean.includes(':')) return false;
  if (isWin && (/[<>|"?*]/.test(slashNorm) || /[<>|"?*]/.test(clean))) return false;
  return true;
}
const pathKeyRaw = file => path.posix.normalize('/' + String(file || '').toLowerCase().replace(/\\/g, '/').replace(/^\/?[a-z]:/, ''))
  .slice(1).replace(/\/$/, '');
const pathKey = file => path.posix.normalize('/' + stripWinTrail(file).toLowerCase().replace(/^\/?[a-z]:/, ''))
  .slice(1).replace(/\/$/, '').replace(/:[^/]*$/, '').replace(/[. ]+(?=\/|$)/g, '');
const canonicalFsPath = (p, { keepRaw = false } = {}) => {
  const s = keepRaw ? String(p || '').replace(/\\/g, '/') : stripWinTrail(p);
  const drive = /^([a-z]:)(?:\/|$)/i.exec(s);
  if (drive) {
    const rest = path.posix.normalize('/' + s.slice(2)).replace(/\/+$/, '');
    return (drive[1] + (rest || '/')).toLowerCase();
  }
  const collapsed = s.replace(/^\/{2,}/, '/');
  return (path.posix.normalize(collapsed).replace(/\/+$/, '') || '/').toLowerCase();
};
const joinFsPath = (base, rel, { keepRaw = false, fallbackDrive = '' } = {}) => {
  let r = keepRaw ? String(rel || '').replace(/\\/g, '/') : stripWinTrail(rel);
  if (/^\/{3,}/.test(r)) r = r.replace(/^\/+/, '/');
  if (/^[a-z]:(?:\/|$)/i.test(r)) {
    const rest = path.posix.normalize('/' + r.slice(2)).replace(/\/+$/, '');
    return r.slice(0, 2) + (rest || '/');
  }
  if (r.startsWith('/')) {
    // 以 \ 或 / 开头不带盘符的路径，按工作目录所在盘算，不按程序所在盘算。
    const baseDrive = base && /^([a-z]:)/i.exec(String(base).replace(/\\/g, '/'));
    const drive = baseDrive ? baseDrive[1] : fallbackDrive;
    return (drive || '') + (path.posix.normalize(r).replace(/\/+$/, '') || '/');
  }
  if (!base) return path.posix.normalize('/' + r).replace(/\/+$/, '') || '/';
  const b = String(base).replace(/\\/g, '/');
  const drive = /^([a-z]:)/i.exec(b);
  if (drive) {
    const joined = path.posix.normalize('/' + b.slice(2) + '/' + r).replace(/\/+$/, '');
    return drive[1] + (joined || '/');
  }
  return path.posix.normalize(b + '/' + r).replace(/\/+$/, '') || '/';
};
const pathInside = (child, parent) => {
  if (!child || !parent) return false;
  if (child === parent) return true;
  const prefix = parent.endsWith('/') ? parent : parent + '/';
  return child.startsWith(prefix);
};
// 可注入平台、路径模块（path.win32 / path.posix）、文件系统与单条命令磁盘调用上限，
// 让 Windows 路径分支在 Linux 测试中也能完整验证，且单条命令共享一份缓存与调用计数上限。
function createFsCtx(opts = {}) {
  if (opts.fsCtx) return opts.fsCtx;
  const pathMod = opts.pathMod || (opts.platform === 'win32' ? path.win32 : opts.platform ? path.posix : path);
  const platform = opts.platform || (pathMod === path.win32 ? 'win32' : pathMod === path.posix ? 'posix' : process.platform);
  const isWin = platform === 'win32';
  const fsMod = opts.fsMod || fs;
  const appRoot = opts.appRoot || APP_ROOT_RAW;
  const driveM = isWin && /^([a-z]:)/i.exec(String(appRoot).replace(/\\/g, '/'));
  const winDriveRoot = driveM ? driveM[1] + '\\' : 'C:\\';
  const limit = Number.isInteger(opts.maxFsCalls) && opts.maxFsCalls >= 0 ? opts.maxFsCalls : MAX_FS_CALLS;
  const maxMs = typeof opts.maxFsMs === 'number' && Number.isFinite(opts.maxFsMs) && opts.maxFsMs >= 0 ? opts.maxFsMs : MAX_FS_MS;
  const maxTotalMs = typeof opts.maxTotalMs === 'number' && Number.isFinite(opts.maxTotalMs) && opts.maxTotalMs >= 0 ? opts.maxTotalMs : MAX_TOTAL_MS;
  const textLimit = Number.isInteger(opts.maxTextChecks) && opts.maxTextChecks >= 0 ? opts.maxTextChecks : MAX_TEXT_CHECKS;
  return {
    platform,
    isWin,
    pathMod,
    fsMod,
    appRoot,
    appText: canonicalFsPath(appRoot),
    appSegs: splitCanonSegs(canonicalFsPath(appRoot)),
    winDriveRoot,
    budget: { count: 0, limit, fsMs: 0, maxMs, startMs: performance.now(), maxTotalMs },
    textBudget: { count: 0, limit: textLimit },
    subBudget: { count: 0, limit: MAX_SUB_CALLS },
    subSeen: new Set(),
    braceCache: new Map(),
    appRootReal: null,
    lstatCache: new Map(),
    realCache: new Map(),
    readdirCache: new Map(),
    globDiskSeen: new Set(),
    extraAbsCache: new Map(),
  };
}
function isTimeBudgetExceeded(ctx) {
  return ctx.budget.fsMs >= ctx.budget.maxMs || (performance.now() - ctx.budget.startMs) >= ctx.budget.maxTotalMs;
}
function getDriveRoot(cwd, ctx) {
  if (!ctx.isWin) return '/';
  const m = cwd && /^([a-z]:)/i.exec(String(cwd).replace(/\\/g, '/'));
  return m ? m[1] + '\\' : ctx.winDriveRoot;
}
function getRealFn(ctx) {
  const usedNative = typeof ctx.fsMod.realpathSync?.native === 'function';
  const fn = usedNative
    ? ctx.fsMod.realpathSync.native.bind(ctx.fsMod.realpathSync)
    : ctx.fsMod.realpathSync.bind(ctx.fsMod);
  return { fn, usedNative };
}
function cachedLstat(cur, ctx) {
  const cacheKey = ctx.isWin ? cur.toLowerCase() : cur;
  let st = ctx.lstatCache.get(cacheKey);
  if (st) return { st };
  if (ctx.budget.count >= ctx.budget.limit || isTimeBudgetExceeded(ctx)) {
    return { budgetExceeded: true };
  }
  ctx.budget.count++;
  const t0 = performance.now();
  try {
    const statRes = ctx.fsMod.lstatSync(cur, { throwIfNoEntry: false });
    st = statRes === undefined ? 'missing' : 'exists';
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENAMETOOLONG' || err.code === 'ENOTDIR')) {
      st = 'missing';
    } else {
      st = 'error';
    }
  }
  ctx.budget.fsMs += performance.now() - t0;
  ctx.lstatCache.set(cacheKey, st);
  return { st };
}
function cachedRealpath(cur, ctx, realFn) {
  const cacheKey = ctx.isWin ? cur.toLowerCase() : cur;
  let realRec = ctx.realCache.get(cacheKey);
  if (realRec) return realRec;
  if (ctx.budget.count >= ctx.budget.limit || isTimeBudgetExceeded(ctx)) {
    return { ok: false, budgetExceeded: true };
  }
  ctx.budget.count++;
  const t0 = performance.now();
  try {
    let realBase = realFn(cur);
    if (ctx.isWin && /^\\\\\?\\[a-z]:\\/i.test(realBase)) realBase = realBase.slice(4);
    if (!realBase || /^[\\/]{2}/.test(realBase) || isUncOrDevicePath(realBase)) {
      realRec = { ok: false, remote: true };
    } else {
      realRec = { ok: true, realBase };
    }
  } catch {
    realRec = { ok: false };
  }
  ctx.budget.fsMs += performance.now() - t0;
  ctx.realCache.set(cacheKey, realRec);
  return realRec;
}
function cachedReaddir(dirPath, ctx) {
  if (typeof ctx.fsMod.readdirSync !== 'function') return { unavailable: true };
  const cacheKey = ctx.isWin ? dirPath.toLowerCase() : dirPath;
  let rec = ctx.readdirCache.get(cacheKey);
  if (rec) return rec;
  if (ctx.budget.count >= ctx.budget.limit || isTimeBudgetExceeded(ctx)) {
    return { budgetExceeded: true };
  }
  ctx.budget.count++;
  const t0 = performance.now();
  try {
    const rawEntries = ctx.fsMod.readdirSync(dirPath);
    const entries = Array.isArray(rawEntries)
      ? rawEntries.map(e => (typeof e === 'string' ? e : (e && typeof e.name === 'string' ? e.name : ''))).filter(Boolean)
      : [];
    rec = { status: 'ok', entries };
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR' || err.code === 'ENAMETOOLONG')) {
      rec = { status: 'missing', entries: [] };
    } else {
      rec = { status: 'error', entries: [] };
    }
  }
  ctx.budget.fsMs += performance.now() - t0;
  ctx.readdirCache.set(cacheKey, rec);
  return rec;
}
// 磁盘层：解析真实路径（含符号链接和 Windows 8.3 短文件名）。
// 目标还没建时沿最近已有上级取真实路径；超次数或累计耗时上限时返回 budgetExceeded，由调用方按「看不全」拦。
function resolveReal(absPath, ctx, { mustExist = false, cwd = '' } = {}) {
  if (typeof absPath !== 'string' || !absPath || absPath.includes('\0')) return { ok: false };
  const normPath = normWinDriveSlashes(absPath, ctx.isWin);
  if (isUrl(normPath) || hasUrl(normPath) || normPath.includes('://')) return { ok: false };
  if (isUncOrDevicePath(normPath) || NT_OBJ_PREFIX_RE.test(normPath) || /^[\\/]{2}/.test(normPath)) return { ok: false, remote: true };
  if (!isLocalAbsPath(normPath)) return { ok: false };

  const clean = stripWinTrail(normPath);
  if (!clean || /^[\\/]{2}/.test(clean)) return { ok: false };
  if (!ctx.isWin && isWinDrivePath(clean)) {
    return mustExist ? { ok: false } : { ok: true, real: canonicalFsPath(clean), exists: false, tailLen: 0, usedNative: false };
  }
  if (ctx.isWin) {
    const body = isWinDrivePath(clean) ? clean.slice(2) : clean;
    if (/[<>:"|?*]/.test(body)) return { ok: false };
  }

  const driveRoot = getDriveRoot(cwd, ctx);
  let cur = ctx.isWin ? ctx.pathMod.resolve(driveRoot, clean) : ctx.pathMod.resolve(clean);
  // 任何磁盘调用前的硬防线：绝不允许 \\、// 或非本机盘符/本机绝对路径进入 fs。
  if (!cur || /^[\\/]{2}/.test(cur)) return { ok: false, remote: true };
  if (ctx.isWin ? !/^[a-z]:\\/i.test(cur) : !/^\/(?!\/)/.test(cur)) return { ok: false };

  const { fn: realFn, usedNative } = getRealFn(ctx);
  const tail = [];
  for (let depth = 0; depth < 256; depth++) {
    if (!cur || /^[\\/]{2}/.test(cur)) return { ok: false, remote: true };
    if (ctx.isWin ? !/^[a-z]:\\/i.test(cur) : !/^\/(?!\/)/.test(cur)) return { ok: false };

    const lRes = cachedLstat(cur, ctx);
    if (lRes.budgetExceeded) return { ok: false, budgetExceeded: true };
    const st = lRes.st;

    if (st === 'missing') {
      if (mustExist) return { ok: false };
      const parent = ctx.pathMod.dirname(cur);
      if (parent === cur) return { ok: true, real: canonicalFsPath(clean), realNative: cur, exists: false, tailLen: tail.length, usedNative };
      tail.push(ctx.pathMod.basename(cur));
      cur = parent;
      continue;
    }
    if (st !== 'exists') return { ok: false };

    const realRec = cachedRealpath(cur, ctx, realFn);
    if (!realRec.ok) return realRec;

    const joined = tail.length ? ctx.pathMod.join(realRec.realBase, ...tail.reverse()) : realRec.realBase;
    return { ok: true, real: canonicalFsPath(joined), realNative: joined, exists: tail.length === 0, tailLen: tail.length, usedNative };
  }
  return { ok: false };
}
// 软链接后接 .. 时的物理逐段解析：先对每段已有目录解符号链接，再消 ..，避免按文字提前消掉 lnk/..。
function resolveRealPhysical(baseDir, rawRel, ctx, { cwd = '' } = {}) {
  if (typeof rawRel !== 'string' || !rawRel || rawRel.includes('\0')) return null;
  const s = normWinDriveSlashes(rawRel, ctx.isWin).replace(/\\/g, '/');
  if (!s || isUrl(s) || hasUrl(s) || s.includes('://') || isUncOrDevicePath(s) || NT_OBJ_PREFIX_RE.test(s) || /^\/\//.test(s)) return null;

  let cur = '';
  let rest = '';
  if (isWinDrivePath(s)) {
    if (!ctx.isWin) return null;
    cur = s.slice(0, 2).toUpperCase() + '\\';
    rest = s.slice(2);
  } else if (s.startsWith('/')) {
    cur = getDriveRoot(cwd, ctx);
    rest = s.slice(1);
  } else {
    if (!baseDir) return null;
    const baseRes = resolveReal(baseDir, ctx, { cwd });
    if (!baseRes.ok) return baseRes;
    cur = baseRes.realNative || (ctx.isWin ? ctx.pathMod.resolve(getDriveRoot(cwd, ctx), baseRes.real) : baseRes.real);
    rest = s;
  }

  const { fn: realFn, usedNative } = getRealFn(ctx);
  const segs = rest.split('/');
  const tail = [];
  for (let i = 0; i < segs.length; i++) {
    const seg = ctx.isWin ? stripWinSeg(segs[i]) : segs[i];
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (tail.length > 0) tail.pop();
      else cur = ctx.pathMod.dirname(cur);
      continue;
    }
    if (tail.length > 0) {
      tail.push(seg);
      continue;
    }
    const candidate = ctx.pathMod.join(cur, seg);
    if (!candidate || /^[\\/]{2}/.test(candidate)) return { ok: false, remote: true };
    if (ctx.isWin ? !/^[a-z]:\\/i.test(candidate) : !/^\/(?!\/)/.test(candidate)) return { ok: false };
    const lRes = cachedLstat(candidate, ctx);
    if (lRes.budgetExceeded) return { ok: false, budgetExceeded: true };
    if (lRes.st === 'missing') {
      tail.push(seg);
      continue;
    }
    if (lRes.st !== 'exists') return { ok: false };
    const realRec = cachedRealpath(candidate, ctx, realFn);
    if (!realRec.ok) return realRec;
    cur = realRec.realBase;
  }
  const joined = tail.length ? ctx.pathMod.join(cur, ...tail) : cur;
  return { ok: true, real: canonicalFsPath(joined), realNative: joined, exists: tail.length === 0, tailLen: tail.length, usedNative };
}
const hasGlobChars = s => typeof s === 'string' && /[*?]|\[[^\]/\\]+\]|[@+*?!]\([^)/\\]+\)/.test(s);
const stripGlobTail = p => {
  const parts = String(p || '').replace(/\\/g, '/').split('/');
  const out = [];
  for (const seg of parts) {
    if (hasGlobChars(seg)) break;
    out.push(seg);
  }
  return out.length ? out.join('/') || '/' : '.';
};
const SENSITIVE_DOT_NAMES = [
  '.env', '.env.local', '.env.production', '.ssh', '.gnupg', '.aws', '.azure', '.kube',
  '.npmrc', '.git', '.git-credentials', '.gitconfig', '.claude', '.claude.json',
  '.codex', '.gemini', '.docker', '.vpsc', '.vpsc-node', '.state', '.password-store',
  '.antigravity', '.mozilla', '.agy-homes', '.netrc', '.pypirc', '.credentials.json',
];
const SENSITIVE_KEY_NAMES = ['id_rsa', 'id_ed25519', 'shadow', 'gshadow', 'sudoers'];
const SENSITIVE_GENERIC_FILES = ['credentials.json', 'passwords.txt'];
const SENSITIVE_EXT_GLOB_RE = /(?:^|\/)\*\.(?:env|pem|key|pfx|p12)$/i;

function globSegToRegex(pattern) {
  if (!pattern || pattern.length > 128) return null;
  if (GLOB_RE_CACHE.has(pattern)) return GLOB_RE_CACHE.get(pattern);
  const save = val => {
    if (GLOB_RE_CACHE.size >= GLOB_RE_CACHE_MAX) GLOB_RE_CACHE.clear();
    GLOB_RE_CACHE.set(pattern, val);
    return val;
  };
  let re = '^';
  let wildcards = 0;
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === '*') {
      while (pattern[i + 1] === '*') i++;
      if (++wildcards > 8) return save(null);
      re += '[^/]*';
      i++;
      continue;
    }
    if (ch === '?') {
      if (pattern[i + 1] === '(') {
        const close = pattern.indexOf(')', i + 2);
        if (close > i + 2) {
          if (++wildcards > 8) return save(null);
          const alts = pattern.slice(i + 2, close).split('|').map(a => a.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
          re += '(?:' + alts.join('|') + ')?';
          i = close + 1;
          continue;
        }
      }
      if (++wildcards > 8) return save(null);
      re += '[^/]';
      i++;
      continue;
    }
    if ((ch === '@' || ch === '+' || ch === '!') && pattern[i + 1] === '(') {
      const close = pattern.indexOf(')', i + 2);
      if (close > i + 2) {
        if (++wildcards > 8) return save(null);
        if (ch === '!') return save(null); // !(...) 取反通配倒向保守命中
        const alts = pattern.slice(i + 2, close).split('|').map(a => a.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
        re += '(?:' + alts.join('|') + ')' + (ch === '+' ? '+' : '');
        i = close + 1;
        continue;
      }
    }
    if (ch === '[') {
      const close = pattern.indexOf(']', i + 1);
      if (close > i + 1) {
        if (++wildcards > 8) return save(null);
        let inner = pattern.slice(i + 1, close);
        const neg = inner[0] === '!' || inner[0] === '^';
        if (neg) inner = inner.slice(1);
        const escaped = inner.replace(/([\\\]])/g, '\\$1');
        re += '[' + (neg ? '^' : '') + escaped + ']';
        i = close + 1;
        continue;
      }
    }
    re += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    i++;
  }
  re += '$';
  try { return save(new RegExp(re, 'i')); } catch { return save(null); }
}
function globSegMatches(pattern, name) {
  if (!pattern || !name) return false;
  const pLow = pattern.toLowerCase();
  const nLow = name.toLowerCase();
  if (!hasGlobChars(pLow)) return pLow === nLow;
  // POSIX 规则：不以点（或显式点字符类）开头的通配不匹配隐藏点文件（避免 * / *.js 误拦）
  if (nLow.startsWith('.') && !/^(?:\.|\[[^!^\]]*\.|[@+?*]\(\.)/.test(pLow)) return false;
  const re = globSegToRegex(pLow);
  return re ? re.test(nLow) : true;
}
function splitCanonSegs(canon) {
  if (!canon) return [];
  const s = String(canon).replace(/\\/g, '/').toLowerCase();
  const dm = /^([a-z]:)(?:\/(.*))?$/.exec(s);
  if (dm) return [dm[1], ...(dm[2] ? dm[2].split('/').filter(Boolean) : [])];
  return s.split('/').filter(Boolean);
}
function buildGlobSegs(rawP, cwd) {
  const norm = String(rawP || '').replace(/\\/g, '/');
  let rawSegs;
  if (isWinDrivePath(norm)) {
    const dm = /^([a-z]:)\/?(.*)$/i.exec(norm);
    rawSegs = [dm[1].toLowerCase(), ...dm[2].split('/')];
  } else if (norm.startsWith('/')) {
    const baseDrive = cwd && /^([a-z]:)/i.exec(String(cwd).replace(/\\/g, '/'));
    rawSegs = baseDrive ? [baseDrive[1].toLowerCase(), ...norm.slice(1).split('/')] : norm.slice(1).split('/');
  } else if (cwd) {
    rawSegs = [...splitCanonSegs(canonicalFsPath(cwd)), ...norm.split('/')];
  } else {
    return null;
  }
  const out = [];
  const hasDrive = Boolean(rawSegs[0] && /^[a-z]:$/.test(rawSegs[0]));
  const minLen = hasDrive ? 1 : 0;
  for (const seg of rawSegs) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (out.length > minLen && !hasGlobChars(out[out.length - 1])) out.pop();
      else out.push('..');
      continue;
    }
    out.push(seg);
  }
  return out;
}
function matchGlobPathAgainstProtected(patSegs, protSegs, { isMutate = false, checkAncestor = false } = {}) {
  if (!patSegs || !protSegs || !protSegs.length) return '';
  let i = 0;
  while (i < patSegs.length && i < protSegs.length) {
    if (patSegs[i] === '**') return CONTROL;
    if (!globSegMatches(patSegs[i], protSegs[i])) return '';
    i++;
  }
  if (i === protSegs.length) return CONTROL;
  if (i === patSegs.length && (isMutate || checkAncestor)) return isMutate ? CONTROL : ANCESTOR_SCOPE;
  return '';
}
function matchGlobPrefix(patSegs, prefixSegs) {
  const lim = Math.min(patSegs.length, prefixSegs.length);
  for (let i = 0; i < lim; i++) {
    if (patSegs[i] === '**') return true;
    if (!globSegMatches(patSegs[i], prefixSegs[i])) return false;
  }
  return true;
}
function checkTextNamedGlobFallback(normSlash) {
  for (const seg of normSlash.split('/')) {
    if (!hasGlobChars(seg)) continue;
    const dot = seg.lastIndexOf('.');
    const stem = dot > 0 ? seg.slice(0, dot) : seg;
    if (/^[a-z\[]/i.test(stem) && stem.replace(/[*?[\]]/g, '').length >= 3 && SENSITIVE_GENERIC_FILES.some(n => globSegMatches(seg, n))) {
      return PRIVATE;
    }
  }
  return '';
}
function checkGlobMatchesProtected(rawPath, cwd, appText, extraTexts, { isMutate = false, checkAncestor = false, hasAnyWinDrive = false, useTextNamedFallback = true, appSegs: preAppSegs = null, extraSegLists: preExtraSegLists = null, ancestorExtraFlags = null } = {}) {
  if (!hasGlobChars(rawPath)) return '';
  const normSlash = rawPath.replace(/\\/g, '/');
  if (SENSITIVE_EXT_GLOB_RE.test(normSlash)) return PRIVATE;

  const patVariants = [];
  const primary = buildGlobSegs(normSlash, cwd);
  if (primary) patVariants.push(primary);
  if (hasAnyWinDrive) {
    const wm = winMountDrivePath(normSlash);
    if (wm) {
      const wSegs = buildGlobSegs(wm, cwd);
      if (wSegs) patVariants.push(wSegs);
    }
  }

  if (patVariants.length) {
    let extraSegLists = preExtraSegLists;
    if (!extraSegLists) {
      extraSegLists = [];
      for (const ex of extraTexts) {
        if (ex) extraSegLists.push(splitCanonSegs(ex));
      }
    }
    const appSegs = preAppSegs || (appText ? splitCanonSegs(appText) : null);
    const appHasDrive = Boolean(appSegs && appSegs[0] && /^[a-z]:$/.test(appSegs[0]));
    const appNoDrive = appHasDrive ? appSegs.slice(1) : null;

    const checkAppSegs = (patSegs, baseSegs) => {
      if (!baseSegs || !baseSegs.length || !matchGlobPrefix(patSegs, baseSegs)) return '';
      if (isMutate || checkAncestor) {
        const whyApp = matchGlobPathAgainstProtected(patSegs, baseSegs, { isMutate, checkAncestor });
        if (whyApp) return whyApp;
      }
      if (patSegs.length < baseSegs.length && !patSegs.includes('**')) {
        return (isMutate || checkAncestor) ? (isMutate ? CONTROL : ANCESTOR_SCOPE) : '';
      }
      if (patSegs.includes('**')) return CONTROL;
      const tailPat = patSegs.slice(baseSegs.length);
      for (const ctrlSegs of PHONE_CONTROL_SEGS) {
        const why = matchGlobPathAgainstProtected(tailPat, ctrlSegs, { isMutate, checkAncestor });
        if (why) return why;
      }
      return '';
    };

    for (const patSegs of patVariants) {
      const patHasDrive = Boolean(patSegs[0] && /^[a-z]:$/.test(patSegs[0]));
      for (let ei = 0; ei < extraSegLists.length; ei++) {
        const protSegs = extraSegLists[ei];
        const allowAnc = checkAncestor && (!ancestorExtraFlags || Boolean(ancestorExtraFlags[ei]));
        const why = matchGlobPathAgainstProtected(patSegs, protSegs, { isMutate, checkAncestor: allowAnc });
        if (why) return why;
        if (protSegs[0] && /^[a-z]:$/.test(protSegs[0]) && !patHasDrive) {
          const whyNoDrive = matchGlobPathAgainstProtected(patSegs, protSegs.slice(1), { isMutate, checkAncestor: allowAnc });
          if (whyNoDrive) return whyNoDrive;
        }
      }
      if (appSegs) {
        const whyApp = checkAppSegs(patSegs, appSegs);
        if (whyApp) return whyApp;
        if (appNoDrive && !patHasDrive) {
          const whyAppNoDrive = checkAppSegs(patSegs, appNoDrive);
          if (whyAppNoDrive) return whyAppNoDrive;
        }
      }
    }
  }

  for (const seg of normSlash.split('/')) {
    if (!hasGlobChars(seg)) continue;
    if (SENSITIVE_DOT_NAMES.some(n => globSegMatches(seg, n))) return PRIVATE;
    if (/^[a-z\[]/i.test(seg) && seg.replace(/[*?[\]]/g, '').length >= 3 && SENSITIVE_KEY_NAMES.some(n => globSegMatches(seg, n))) {
      return PRIVATE;
    }
  }
  if (useTextNamedFallback) {
    const namedWhy = checkTextNamedGlobFallback(normSlash);
    if (namedWhy) return namedWhy;
  }
  return '';
}
const controlPaths = PHONE_CONTROL.map(p => '/' + p + '/');
const CONTROL_PREFIX_RE = new RegExp(
  '/(?:' + [...new Set(PHONE_CONTROL.map(p => p.split('/')[0]))].map(s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') + ')/',
);
// 仅在测试等未落在真实磁盘上的合成路径里，拦住明显指向回环的多段中间目录（如 local/public、cloud/web），
// 不按单段目录名（local/remote/cloud/tools/product）或配置目录前缀（users）误拦普通项目。
const controlMultiPrefixes = [...new Set(PHONE_CONTROL.flatMap(p => {
  const segs = p.split('/');
  const out = [];
  for (let i = 2; i < segs.length; i++) out.push('/' + segs.slice(0, i).join('/') + '/');
  return out;
}))];
function matchControlGlob(glob, p) {
  if (!glob) return false;
  const dir = p.slice(0, p.lastIndexOf('/', p.length - 2) + 1);
  const name = p.slice(dir.length, -1);
  return dir !== '/' && glob[1].endsWith(dir) && name.startsWith(glob[2]) && name.endsWith(glob[3]);
}
function checkContainment(target, isMutate, appCanon, extraCanons, cwd, { checkAncestor = false, ancestorExtras = null } = {}) {
  if (!target) return '';
  let ancestorHit = false;
  if (appCanon) {
    if (isMutate && (target === appCanon || pathInside(appCanon, target))) return CONTROL;
    if (pathInside(target, appCanon) || (isMutate || checkAncestor) && pathInside(appCanon, target)) {
      for (const p of PHONE_CONTROL) {
        const ctrl = appCanon === '/' ? '/' + p : appCanon + '/' + p;
        if (pathInside(target, ctrl)) return CONTROL;
        if (isMutate && pathInside(ctrl, target)) return CONTROL;
        if (checkAncestor && pathInside(ctrl, target)) ancestorHit = true;
      }
    }
    if ((!isWinDrivePath(target) || (cwd && !isWinDrivePath(cwd))) && isWinDrivePath(appCanon)) {
      const appNoDrive = appCanon.slice(2);
      const tNoDrive = isWinDrivePath(target) ? target.slice(2) : target;
      if (isMutate && (tNoDrive === appNoDrive || pathInside(appNoDrive, tNoDrive))) return CONTROL;
      if (pathInside(tNoDrive, appNoDrive) || (isMutate || checkAncestor) && pathInside(appNoDrive, tNoDrive)) {
        for (const p of PHONE_CONTROL) {
          const ctrl = appNoDrive === '/' ? '/' + p : appNoDrive + '/' + p;
          if (pathInside(tNoDrive, ctrl)) return CONTROL;
          if (isMutate && pathInside(ctrl, tNoDrive)) return CONTROL;
          if (checkAncestor && pathInside(ctrl, tNoDrive)) ancestorHit = true;
        }
      }
    }
  }
  for (const ex of extraCanons) {
    if (!ex) continue;
    if (pathInside(target, ex) || isMutate && pathInside(ex, target)) return CONTROL;
    // 兼容 Windows 去掉盘符后的工作目录核对（code-session 约 1420 行）。
    if ((!isWinDrivePath(target) || (cwd && !isWinDrivePath(cwd))) && isWinDrivePath(ex)) {
      const exNoDrive = ex.slice(2);
      const tNoDrive = isWinDrivePath(target) ? target.slice(2) : target;
      if (pathInside(tNoDrive, exNoDrive) || isMutate && pathInside(exNoDrive, tNoDrive)) return CONTROL;
    }
  }
  if (checkAncestor && !ancestorHit) {
    const ancExtras = ancestorExtras || extraCanons;
    for (const ex of ancExtras) {
      if (!ex) continue;
      if (pathInside(ex, target)) { ancestorHit = true; break; }
      if ((!isWinDrivePath(target) || (cwd && !isWinDrivePath(cwd))) && isWinDrivePath(ex)) {
        const exNoDrive = ex.slice(2);
        const tNoDrive = isWinDrivePath(target) ? target.slice(2) : target;
        if (pathInside(exNoDrive, tNoDrive)) { ancestorHit = true; break; }
      }
    }
  }
  return ancestorHit ? ANCESTOR_SCOPE : '';
}
function checkKeyRules(key, relative, file, { isMutate, kind, skipProtectedName, extra, cwd, skipIncomplete = false }) {
  for (let i = skipIncomplete ? 1 : 0; i < PHONE_PATH_RULES.length; i++) {
    const [, pattern, reason] = PHONE_PATH_RULES[i];
    if (key && pattern.test(key) || relative && pattern.test(relative)) return reason;
  }
  // 递归删整个设置目录会连同里面的登录文件一起删，普通单个文件仍按上面的具体位置判断。
  if (isMutate && /(?:^|\/)\.(?:config|docker)$/.test(key)) return PRIVATE;
  // 私人目录和回环代码按完整位置认。文件名里的 token、install 等只看明写的部分，
  // 否则在名为 tokenizer 的普通项目里，连 npm test 也会被当成读取凭据。
  if (key && (SECRET_PATH.test(key) || isPrivatePath(key)) || relative && RISKY[0][0].test(relative)) return PRIVATE;
  // 普通子命令（如 npm install）不是 install 文件。明确作为读写目标的裸文件名仍要检查。
  if (!skipProtectedName && relative && (kind !== 'argument' || /[./]/.test(file)) && PROTECTED_NAME.test(relative)) return CONTROL;

  const full = '/' + key + '/';
  // 明写了目录和通配文件名时，不能用 remote/agent.* 绕过。普通的 remote/*.md 仍可读。
  if (key && CONTROL_PREFIX_RE.test(full)) {
    const glob = kind !== 'file' && /[*?]/.test(key) && /^(.*\/)([^/?*]*)[?*][^/]*?([^/?*]*)$/.exec('/' + key);
    if (controlPaths.some(p => full.includes(p) || matchControlGlob(glob, p))) return CONTROL;
  }
  if (!cwd && key) {
    for (const p of extra) {
      if (typeof p === 'string' && p && !isLocalAbsPath(p) && full.includes('/' + pathKey(p) + '/')) return CONTROL;
    }
  }
  if (kind === 'file' && relative) {
    for (const [, pattern, reason] of PHONE_FILE_RULES) if (pattern.test(relative)) return reason;
  }
  return '';
}
// 原则 1 第一层：文字层核对（零磁盘调用、任何情况下都必须执行）。
function checkPathTextLayer(file, opts = {}) {
  const {
    cwd, extra = [], kind = 'file', skipProtectedName = false,
    isLocalFilePos = false, isGitRev = false, hasEscapedSlash = false,
    checkAncestor = false, fromInnerQuoteStrip = false,
  } = opts;
  if (typeof file !== 'string' || !file) return { block: '', skipDisk: true };
  if (INCOMPLETE.test(file)) return { block: '手机上看不到完整文件名', skipDisk: true };
  if (cwd && isUncOrDevicePath(cwd)) return { block: REMOTE, skipDisk: true };

  const fsCtx = createFsCtx(opts);
  const isWin = fsCtx.isWin;
  const isMutate = kind === 'subdir' || kind === 'mutate';
  let checkTarget = file;
  let skipDisk = false;
  let weirdReason = '';

  // 1) 网址协议形态：file://（含 file:/）先百分号解码再核对，非本机 file:// 与 smb/cifs 拦连别的机器；
  //    仅两字母以上已知远程协议、且不含 .. 且不在本地文件位置时免文字拼接与查盘；Windows 单字母 G:// 不在此豁免。
  const fu = parseFileUrl(file);
  if (fu) {
    skipDisk = true;
    if (fu.remote) return { block: REMOTE, skipDisk: true };
    if (fu.malformed) return { block: PARTIAL, skipDisk: true };
    if (fu.localPath) checkTarget = fu.localPath;
  } else if (isUrl(file)) {
    skipDisk = true;
    if (isRemoteUrlScheme(file)) return { block: REMOTE, skipDisk: true };
    if (isKnownRemoteUrl(file) && !hasDotDotSeg(file) && !isLocalFilePos) {
      return { block: '', skipDisk: true };
    }
  }

  // Windows 上 G://... 按盘符路径 G:/... 归一后再走文字层与磁盘层。
  const hadSingleLetterScheme = /^[a-z]:[\\/]{2,}/i.test(checkTarget);
  if (isWin && hadSingleLetterScheme) {
    checkTarget = normWinDriveSlashes(checkTarget, true);
  }

  // 2) NT 对象管理器 \??\ 前缀：\??\UNC\ 按连别的机器拦；其余剥掉 \??\ 先过受保护目录，再按看不全拦。
  if (NT_OBJ_PREFIX_RE.test(checkTarget)) {
    skipDisk = true;
    if (DEVICE_OR_NT_UNC_RE.test(checkTarget)) return { block: REMOTE, skipDisk: true };
    checkTarget = checkTarget.slice(4);
    weirdReason = PARTIAL;
  }

  // 3) UNC / 设备路径（\\host\...、//host/...、//host、\\?\、\\.\、//\host/...）：零磁盘直接拦。
  //    纯三正斜杠 ///... 留到受保护目录文字层之后再判网络路径，保证 Linux 上 ///home/u/private 先报受保护目录。
  const isPureTripleSlash = /^\/{3,}/.test(checkTarget);
  if (!isPureTripleSlash && isUncOrDevicePath(checkTarget)) {
    return { block: REMOTE, skipDisk: true };
  }
  if (isPureTripleSlash) skipDisk = true;

  // 4) 构造文字层归一视图：同时保留未剥空格/点空格的原始段与剥除 Windows 尾部点/空格/流名的段，两者都要查。
  const slashTarget = isPureTripleSlash ? checkTarget.replace(/^\/+/, '/') : checkTarget;
  const slashNorm = slashTarget.includes('\\') ? slashTarget.replace(/\\/g, '/') : slashTarget;
  if (slashNorm.startsWith('/') && (/^\/(?:proc|dev)\//i.test(slashNorm) || slashNorm.includes('..')) &&
      (PROC_OR_FD_RE.test(slashNorm) || PROC_OR_FD_RE.test(path.posix.normalize(slashNorm)))) {
    skipDisk = true;
    if (!weirdReason) weirdReason = PARTIAL;
  }

  const targetColonStart = /^[a-z]:/i.test(slashTarget) ? 2 : 0;
  const simpleTarget = !slashTarget.includes(':', targetColonStart) && !/[. ](?:[\\/]|$)/.test(slashTarget);
  const cwdColonStart = cwd && /^[a-z]:/i.test(cwd) ? 2 : 0;
  const simpleCwd = !cwd || (!cwd.includes(':', cwdColonStart) && !/[. ](?:[\\/]|$)/.test(cwd));
  const relWin = pathKey(slashTarget);
  const relRaw = simpleTarget ? relWin : pathKeyRaw(slashTarget);
  const absTarget = isLocalAbsPath(slashTarget);
  const keyWin = cwd && !absTarget ? pathKey(cwd + '/' + slashTarget) : relWin;
  const keyRaw = simpleTarget && simpleCwd
    ? keyWin
    : (cwd && !absTarget ? pathKeyRaw(cwd + '/' + slashTarget) : relRaw);

  const ruleOpts = { isMutate, kind, skipProtectedName, extra, cwd, skipIncomplete: !cwd || !INCOMPLETE.test(cwd) };
  if (relWin || keyWin) {
    const why = checkKeyRules(keyWin, relWin, slashTarget, ruleOpts);
    if (why) return { block: why, skipDisk: true };
  }
  if ((relRaw && relRaw !== relWin) || (keyRaw && keyRaw !== keyWin)) {
    const why = checkKeyRules(keyRaw, relRaw, slashTarget, ruleOpts);
    if (why) return { block: why, skipDisk: true };
  }

  // 5) 文字层受保护目录包含关系（appRoot + extra）与通配符模式匹配：零磁盘调用、始终执行。
  const appText = fsCtx.appText;
  const hasAnyWinDrive = opts.hasAnyWinDrive !== undefined ? opts.hasAnyWinDrive : (
    isWin || isWinDrivePath(fsCtx.appRoot) || (cwd && isWinDrivePath(cwd)) ||
    extra.some(e => typeof e === 'string' && isWinDrivePath(e))
  );
  let extraTexts = opts.extraTexts;
  let ancestorExtraTexts = opts.ancestorExtraTexts;
  let ancestorExtraFlags = opts.ancestorExtraFlags;
  if (!extraTexts) {
    extraTexts = [];
    ancestorExtraTexts = [];
    ancestorExtraFlags = [];
    for (const e of extra) {
      if (typeof e !== 'string' || !e) continue;
      if (isUncOrDevicePath(e)) return { block: REMOTE, skipDisk: true };
      const isAbsOrParent = isLocalAbsPath(e) || hasDotDotSeg(e);
      const exAbs = isLocalAbsPath(e) ? e : (cwd ? joinFsPath(cwd, e) : '');
      if (!exAbs) continue;
      const cWin = canonicalFsPath(exAbs);
      const includeAnc = isAbsOrParent || Boolean(opts.textOnly);
      extraTexts.push(cWin);
      ancestorExtraFlags.push(includeAnc);
      if (includeAnc) ancestorExtraTexts.push(cWin);
      const exRaw = canonicalFsPath(exAbs, { keepRaw: true });
      if (exRaw !== cWin) {
        extraTexts.push(exRaw);
        ancestorExtraFlags.push(includeAnc);
        if (includeAnc) ancestorExtraTexts.push(exRaw);
      }
    }
  } else if (opts.textOnly) {
    ancestorExtraTexts = extraTexts;
    ancestorExtraFlags = null;
  }

  // 读取范围直接写成 ~ 或 ~/（主目录包含 .ssh/.aws/.claude/.config/vpsc 等受保护位置）
  if (checkAncestor && /^~[\\/]?$/.test(slashTarget)) {
    return { block: ANCESTOR_SCOPE, skipDisk: true };
  }

  const targetHasGlob = hasGlobChars(slashTarget);
  const hasDiskGlobLayer = Boolean(
    targetHasGlob && !opts.textOnly && !skipDisk &&
    (cwd || absTarget) && isSafeLocalTarget(stripGlobTail(slashTarget), isWin) &&
    typeof fsCtx.fsMod.readdirSync === 'function'
  );
  if (targetHasGlob) {
    const globWhy = checkGlobMatchesProtected(slashTarget, cwd, appText, extraTexts, {
      isMutate,
      checkAncestor,
      hasAnyWinDrive,
      useTextNamedFallback: !hasDiskGlobLayer,
      appSegs: fsCtx.appSegs,
      extraSegLists: opts.extraSegLists || null,
      ancestorExtraFlags: ancestorExtraFlags || null,
    });
    if (globWhy) return { block: globWhy, skipDisk: true };
  }

  const targetTexts = new Set();
  let primaryCanon = '';
  const addTargetVariants = rawP => {
    if (!rawP) return;
    const tForJoin = targetHasGlob ? stripGlobTail(rawP) : rawP;
    if (cwd || isLocalAbsPath(tForJoin) || /^\/{3,}/.test(tForJoin)) {
      const joinedWin = joinFsPath(cwd, tForJoin, { keepRaw: false });
      const cWin = canonicalFsPath(joinedWin);
      if (!primaryCanon) primaryCanon = cWin;
      targetTexts.add(cWin);
      if (!simpleTarget || !simpleCwd) {
        const joinedRaw = joinFsPath(cwd, tForJoin, { keepRaw: true });
        targetTexts.add(canonicalFsPath(joinedRaw, { keepRaw: true }));
      }
      if (isWin && isDriveRelRoot(tForJoin) && cwd && !isWinDrivePath(cwd)) {
        const fbDrive = fsCtx.winDriveRoot.slice(0, 2);
        targetTexts.add(canonicalFsPath(joinFsPath(cwd, tForJoin, { keepRaw: false, fallbackDrive: fbDrive })));
      }
    }
    // POSIX 上单字母加冒号（如 a://../../conf/settings.json）不是盘符；Windows 上带 .. 的伪单字母协议（如 x://a/../../../conf/x）也按相对 cwd 再查一遍。
    if (cwd && ((!isWin && /^[a-z]:/i.test(tForJoin)) || (isWin && hadSingleLetterScheme && hasDotDotSeg(tForJoin)))) {
      targetTexts.add(canonicalFsPath(cwd + '/' + stripWinTrail(file)));
      targetTexts.add(canonicalFsPath(cwd + '/' + file, { keepRaw: true }));
    }
    // 含协议外形且带 .. 时（如 sort x://a/../../conf/settings.json），剥除 scheme:// 后再按相对 cwd 核对一次。
    if (cwd && hasDotDotSeg(file) && /^[a-z][a-z0-9+.-]*:\/\//i.test(file)) {
      const afterScheme = file.slice(file.indexOf('://') + 3);
      if (afterScheme) {
        targetTexts.add(canonicalFsPath(joinFsPath(cwd, stripWinTrail(afterScheme))));
        targetTexts.add(canonicalFsPath(joinFsPath(cwd, afterScheme, { keepRaw: true }), { keepRaw: true }));
      }
    }
    // Windows 盘符挂载写法：/g/...、/cygdrive/g/...、/mnt/g/...、/g:/... -> g:/...
    if (hasAnyWinDrive) {
      const wm = winMountDrivePath(tForJoin);
      if (wm) {
        targetTexts.add(canonicalFsPath(wm));
        targetTexts.add(canonicalFsPath(wm, { keepRaw: true }));
      }
    }
  };
  addTargetVariants(slashTarget);

  const isPureMultiSlash = /^[\\/]{2,}$/.test(slashTarget);
  const containOpts = {
    checkAncestor: checkAncestor && !targetHasGlob && !isPureMultiSlash,
    ancestorExtras: ancestorExtraTexts || extraTexts,
  };
  for (const t of targetTexts) {
    const why = checkContainment(t, isMutate, appText, extraTexts, cwd, containOpts);
    if (why) return { block: why, skipDisk: true };
  }

  // 6) 纯三正斜杠未命中受保护目录时：形如 ///host/share/x 按连别的机器拦；Windows 上其余 ///... 按看不全拦。
  if (isPureTripleSlash) {
    if (TRIPLE_SLASH_UNC_RE.test(checkTarget)) return { block: REMOTE, skipDisk: true };
    if (isWin) return { block: PARTIAL, skipDisk: true };
  }

  // 7) 原则 4：拿不准的怪写法按「看不全」拦（只限真怪的，不能误拦正常命令）。
  if (!weirdReason && hasWeirdIllegalBeforeDotDot(file)) {
    weirdReason = PARTIAL;
    skipDisk = true;
  }
  if (!weirdReason && hasEscapedSlash && /^[\\/]{2,}$/.test(file)) {
    weirdReason = PARTIAL;
    skipDisk = true;
  }
  if (!weirdReason && !fromInnerQuoteStrip && /^[a-z]:(?![\\/])/i.test(file)) {
    if (kind === 'file' || kind === 'subdir') return { block: CONTROL, skipDisk: true };
    if (isMutate || kind === 'target') { weirdReason = PARTIAL; skipDisk = true; }
  }

  const hasShortName = !isGitRev && hasShortNameSeg(slashTarget);
  return {
    block: '',
    skipDisk,
    weirdReason,
    hasShortName,
    targetHasGlob,
    key: keyWin || keyRaw,
    primaryCanon,
    slashTarget,
  };
}
function resolveExtraReals(extra, cwd, fsCtx) {
  const out = [];
  const ancestorReals = [];
  for (const e of extra) {
    if (typeof e !== 'string' || !e) continue;
    if (isUncOrDevicePath(e)) return { fail: true, remote: true };
    const abs = isLocalAbsPath(e);
    const isAbsOrParent = abs || hasDotDotSeg(e);
    if (abs && fsCtx.extraAbsCache.has(e)) {
      const cached = fsCtx.extraAbsCache.get(e);
      if (cached.fail) return cached;
      out.push(cached.real);
      ancestorReals.push(cached.real);
      continue;
    }
    const extraAbs = abs ? e : (cwd ? joinFsPath(cwd, e) : '');
    if (!extraAbs) continue;
    const extraRes = resolveReal(extraAbs, fsCtx, { cwd });
    if (extraRes.budgetExceeded) return { fail: true, budgetExceeded: true };
    if (!extraRes.ok) {
      const rec = { fail: true, remote: extraRes.remote };
      if (abs) fsCtx.extraAbsCache.set(e, rec);
      return rec;
    }
    if (abs) fsCtx.extraAbsCache.set(e, { fail: false, real: extraRes.real });
    out.push(extraRes.real);
    if (isAbsOrParent || extraRes.exists) ancestorReals.push(extraRes.real);
  }
  return { fail: false, reals: out, ancestorReals };
}
// 原则 1 第二层：磁盘层核对（只对确认是本机路径的做，解符号链接与 8.3 短文件名；预算或耗时用完按「看不全」拦）。
function checkPathDiskLayer(file, textInfo, opts = {}) {
  const {
    cwd, extra = [], kind = 'file', appRootReal, cwdRes: preCwdRes, extraReals, ancestorExtraReals,
    skipProtectedName = false, checkAncestor = false,
  } = opts;
  const fsCtx = createFsCtx(opts);
  const isMutate = kind === 'subdir' || kind === 'mutate';
  const slashTarget = textInfo.slashTarget || file;
  const containOpts = { checkAncestor: checkAncestor && !textInfo.targetHasGlob, ancestorExtras: ancestorExtraReals || null };

  if (textInfo.skipDisk) {
    if (textInfo.weirdReason) return textInfo.weirdReason;
    if (textInfo.hasShortName) return PARTIAL;
    return '';
  }

  const appReal = appRootReal || resolveReal(fsCtx.appRoot, fsCtx, { mustExist: true });
  if (appReal.budgetExceeded) return PARTIAL;
  if (!appReal.ok) return appReal.remote ? REMOTE : CONTROL;
  const appCanon = appReal.real;

  const absFile = isLocalAbsPath(slashTarget);
  let cwdRes = preCwdRes || null;
  let shortResolved = !textInfo.hasShortName;

  if (cwd || absFile) {
    const targetForReal = hasGlobChars(slashTarget) ? stripGlobTail(slashTarget) : slashTarget;
    const safeLocal = !/^[\\/]{2}/.test(slashTarget) && isSafeLocalTarget(targetForReal, fsCtx.isWin);
    if (!safeLocal) {
      if (kind === 'file' || kind === 'subdir') return CONTROL;
      if (/^[a-z]:(?![\\/])/i.test(targetForReal) && isMutate) return CONTROL;
    } else {
      if (cwd && !cwdRes) {
        if (isUncOrDevicePath(cwd)) return REMOTE;
        cwdRes = resolveReal(cwd, fsCtx, { cwd });
        if (cwdRes.budgetExceeded) return PARTIAL;
        if (!cwdRes.ok) return cwdRes.remote ? REMOTE : CONTROL;
      }
      let reals = extraReals;
      let ancReals = ancestorExtraReals;
      if (!reals) {
        const er = resolveExtraReals(extra, cwd, fsCtx);
        if (er.budgetExceeded) return PARTIAL;
        if (er.fail) return er.remote ? REMOTE : CONTROL;
        reals = er.reals;
        ancReals = er.ancestorReals;
      }
      containOpts.ancestorExtras = ancReals || reals;

      const checkResolved = targetRes => {
        if (targetRes.budgetExceeded) return PARTIAL;
        if (!targetRes.ok) return targetRes.remote ? REMOTE : CONTROL;
        const target = targetRes.real;
        const why = checkContainment(target, isMutate, appCanon, reals, cwd, containOpts);
        if (why) return why;
        // 符号链接或 8.3 短名展开后，若落到了密钥/受保护文件位置也要拦（只对改变后的文件名段复核文件名规则，不误伤上级目录名如 tokenizer）。
        if (target !== textInfo.primaryCanon) {
          const realKey = pathKey(target);
          if (realKey && realKey !== textInfo.key) {
            const origBase = textInfo.key ? textInfo.key.slice(textInfo.key.lastIndexOf('/') + 1) : '';
            const realBase = realKey.slice(realKey.lastIndexOf('/') + 1);
            const relForReal = realBase !== origBase ? realBase : '';
            const rWhy = checkKeyRules(realKey, relForReal, target, { isMutate, kind, skipProtectedName, extra, cwd });
            if (rWhy) return rWhy;
          }
        }
        if (textInfo.hasShortName) {
          if (!hasShortNameSeg(target)) {
            shortResolved = true;
          } else if (kind === 'file' && (!fsCtx.isWin || targetRes.usedNative)) {
            const slashParts = slashTarget.replace(/\\/g, '/').split('/').filter(Boolean);
            const parentHasShort = slashParts.slice(0, -1).some(seg => SHORT_NAME_SEG_RE.test(seg));
            if (targetRes.exists || (!parentHasShort && targetRes.tailLen <= 1)) {
              shortResolved = true;
            }
          }
        }
        return '';
      };

      const candidatesToResolve = [];
      const primaryAbs = isWinDrivePath(targetForReal) ? targetForReal : joinFsPath(cwd, targetForReal);
      candidatesToResolve.push(primaryAbs);
      if (fsCtx.isWin) {
        const wm = winMountDrivePath(targetForReal);
        if (wm) candidatesToResolve.push(wm);
      }

      let primaryTargetRes = null;
      for (const targetAbs of candidatesToResolve) {
        const targetRes = resolveReal(targetAbs, fsCtx, { cwd });
        if (!primaryTargetRes) primaryTargetRes = targetRes;
        const why = checkResolved(targetRes);
        if (why) return why;
      }

      // 软链接后接 .. 时，按物理路径先解链接再消 ..（如 POSIX 下的 lnk-ok/../conf/settings.json）。
      if (hasDotDotSeg(targetForReal)) {
        const physRes = resolveRealPhysical(cwd, targetForReal, fsCtx, { cwd });
        if (physRes) {
          const why = checkResolved(physRes);
          if (why) return why;
        }
      }

      // 次要项：有磁盘层时，通配符按磁盘上实际匹配到的条目核对，保证 *.json 与 c*.json 在同目录结论一致。
      if (textInfo.targetHasGlob && primaryTargetRes && primaryTargetRes.ok && primaryTargetRes.exists && primaryTargetRes.realNative) {
        const slashParts = slashTarget.replace(/\\/g, '/').split('/');
        const firstGlobIdx = slashParts.findIndex(seg => hasGlobChars(seg));
        const globSegs = firstGlobIdx >= 0 ? slashParts.slice(firstGlobIdx).filter(Boolean) : [];
        if (globSegs.length) {
          let curDirs = [primaryTargetRes.realNative];
          let readdirUnavailable = false;
          const MAX_GLOB_MATCHES = 256;
          for (let gi = 0; gi < globSegs.length && curDirs.length; gi++) {
            const seg = globSegs[gi];
            const nextLevel = [];
            if (seg === '**') {
              const queue = curDirs.map(d => ({ dir: d, depth: 0 }));
              const seenDirs = new Set();
              let visited = 0;
              while (queue.length) {
                const { dir, depth: dd } = queue.shift();
                const dKey = fsCtx.isWin ? dir.toLowerCase() : dir;
                if (seenDirs.has(dKey)) continue;
                seenDirs.add(dKey);
                nextLevel.push(dir);
                if (dd >= 4 || ++visited > 64) continue;
                const rd = cachedReaddir(dir, fsCtx);
                if (rd.budgetExceeded) return PARTIAL;
                if (rd.unavailable) { readdirUnavailable = true; break; }
                if (rd.status === 'error') return PARTIAL;
                if (rd.status !== 'ok') continue;
                for (const ent of rd.entries) {
                  if (ent.startsWith('.')) continue;
                  const child = fsCtx.pathMod.join(dir, ent);
                  const lst = cachedLstat(child, fsCtx);
                  if (lst.budgetExceeded) return PARTIAL;
                  if (lst.st === 'exists') queue.push({ dir: child, depth: dd + 1 });
                }
              }
              if (readdirUnavailable) break;
            } else if (!hasGlobChars(seg)) {
              for (const dir of curDirs) {
                const child = fsCtx.pathMod.join(dir, seg);
                const lst = cachedLstat(child, fsCtx);
                if (lst.budgetExceeded) return PARTIAL;
                if (lst.st === 'error') return PARTIAL;
                if (lst.st === 'exists') nextLevel.push(child);
              }
            } else {
              for (const dir of curDirs) {
                const rd = cachedReaddir(dir, fsCtx);
                if (rd.budgetExceeded) return PARTIAL;
                if (rd.unavailable) { readdirUnavailable = true; break; }
                if (rd.status === 'error') return PARTIAL;
                if (rd.status !== 'ok') continue;
                for (const ent of rd.entries) {
                  if (globSegMatches(seg, ent)) {
                    nextLevel.push(fsCtx.pathMod.join(dir, ent));
                    if (nextLevel.length > MAX_GLOB_MATCHES) return PARTIAL;
                  }
                }
              }
              if (readdirUnavailable) break;
            }
            curDirs = nextLevel;
          }
          if (readdirUnavailable) {
            const fbWhy = checkTextNamedGlobFallback(slashTarget.replace(/\\/g, '/'));
            if (fbWhy) return fbWhy;
          } else {
            for (const matchPath of curDirs) {
              const seenKey = (fsCtx.isWin ? matchPath.toLowerCase() : matchPath) + '\0' + kind + '\0' + (checkAncestor ? '1' : '0') + '\0' + (skipProtectedName ? '1' : '0');
              if (fsCtx.globDiskSeen.has(seenKey)) continue;
              fsCtx.globDiskSeen.add(seenKey);
              const mKey = pathKey(matchPath);
              const mBase = mKey.includes('/') ? mKey.slice(mKey.lastIndexOf('/') + 1) : mKey;
              const kWhy = checkKeyRules(mKey, mBase, matchPath, { isMutate, kind, skipProtectedName, extra, cwd });
              if (kWhy) return kWhy;
              const mRes = resolveReal(matchPath, fsCtx, { cwd });
              const mWhy = checkResolved(mRes);
              if (mWhy) return mWhy;
            }
          }
        }
      }
    }
  }

  const full = '/' + (textInfo.key || '') + '/';
  if (isMutate && cwdRes && cwdRes.ok && !cwdRes.exists && controlMultiPrefixes.some(pre => full.endsWith(pre))) {
    return CONTROL;
  }
  if (textInfo.weirdReason) return textInfo.weirdReason;
  if (!shortResolved) return PARTIAL;
  return '';
}
function phonePathBlock(file, opts = {}) {
  try {
    const textInfo = checkPathTextLayer(file, opts);
    if (textInfo.block) return textInfo.block;
    if (opts.textOnly) return textInfo.weirdReason || (textInfo.hasShortName ? PARTIAL : '');
    return checkPathDiskLayer(file, textInfo, opts);
  } catch {
    return CONTROL;
  }
}

const DELETE_TOOL_RE = /(?:^|[\s/;|&({])(remove-item|ri|rm|del|erase|rd|rmdir)(?:\.exe)?(?=[\s/<>]|\.\.|$)/gi;
const RECURSIVE = /(?:^|\s)(?:--(?:r|re|rec\w*)|-re\w*|-[dfiprvwx]*r[dfiprvwx]*)(?=$|[\s:=/)}.$%*?~<>;|&])/i;
const CMD_RECURSIVE = /\/s(?=$|[^a-z0-9_-])/i;
const HIDDEN_CMD_WORD = /[$`]|\\x/i;
const PS_ENV_ASSIGN_RE = /^\$env:[A-Za-z_]\w*=/i;
const SAFE_PS_ENV_ASSIGN_RE = /^\$env:[A-Za-z_]\w*=(?:"[A-Za-z0-9_.:-]*"|'[A-Za-z0-9_.:-]*'|[A-Za-z0-9_.:-]+)$/i;
function isSafePsEnvAssign(rawTok) {
  if (!SAFE_PS_ENV_ASSIGN_RE.test(rawTok)) return false;
  const rhs = rawTok.slice(rawTok.indexOf('=') + 1).replace(/^['"]|['"]$/g, '');
  if (rhs.startsWith('.') || rhs.includes('..')) return false;
  return true;
}
const MUTATE_CMDS = new Set([
  'rm', 'ri', 'rd', 'rmdir', 'del', 'erase', 'unlink', 'remove-item', 'clear-item', 'clear-content',
  'mv', 'move', 'ren', 'rename', 'move-item', 'rename-item', 'mi', 'rni',
  'cp', 'copy', 'xcopy', 'robocopy', 'copy-item', 'cpi', 'rsync', 'install', 'dd',
  'tee', 'out-file', 'set-content', 'add-content', 'ac', 'new-item', 'ni',
  'touch', 'truncate', 'patch', 'chmod', 'chown', 'chgrp', 'attrib', 'icacls', 'takeown', 'ln', 'mklink',
]);
const TARGET_CMDS = new Set([
  'cat', 'gc', 'type', 'more', 'less', 'head', 'tail', 'wc', 'node', 'notepad',
  'cd', 'chdir', 'pushd', 'sl', 'set-location', 'push-location',
  'get-content', 'curl', 'wget', 'scp', 'sftp', 'ftp', 'tar', 'zip', 'unzip', 'gzip',
  'base64', 'openssl', 'sed', 'awk', 'gawk', 'perl', 'python', 'python3', 'ruby',
]);
const CD_CMDS = new Set(['cd', 'chdir', 'pushd', 'set-location', 'sl', 'push-location']);
const POPD_CMDS = new Set(['popd', 'pop-location']);
const LIST_CMDS = new Set(['ls', 'dir', 'gci', 'get-childitem']);
const WRAPPER_CMDS = new Set([
  'sudo', 'doas', 'env', 'xargs', 'nohup', 'exec', 'command', 'builtin', 'time', 'nice',
  'ionice', 'stdbuf', 'timeout', 'setsid', 'chroot', 'watch', 'busybox', 'winpty', 'strace',
  'wsl', 'start', 'call', 'conhost', 'unbuffer', 'flock', 'ssh-agent',
]);
const SHELL_KEYWORDS = new Set(['if', 'then', 'elif', 'else', 'do', 'while', 'until']);
const SHELL_C_CMDS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'ash', 'csh', 'tcsh', 'mksh', 'nu']);
const PRINT_CMDS = new Set(['echo', 'printf', 'write-host', 'write-output']);
const PKG_CMDS = new Set(['npm', 'pnpm', 'yarn', 'npx']);
const DOWNLOAD_CMDS = new Set(['curl', 'wget', 'iwr', 'irm', 'invoke-webrequest', 'invoke-restmethod', 'bitsadmin', 'certutil', 'start-bitstransfer', 'aria2c']);
const LOCAL_FILE_READ_CMDS = new Set(['cat', 'gc', 'get-content', 'type', 'more', 'less', 'head', 'tail', 'wc', 'notepad']);
const GREP_CMDS = new Set(['grep', 'egrep', 'fgrep', 'rg']);
const AWK_CMDS = new Set(['awk', 'gawk', 'mawk', 'nawk']);
const READ_WRITE_CMDS = new Set([
  ...MUTATE_CMDS, ...LOCAL_FILE_READ_CMDS, ...GREP_CMDS, ...AWK_CMDS,
  'sed', 'findstr', 'select-string', 'sls', 'sort', 'uniq', 'diff', 'cmp', 'comm', 'cut', 'paste',
  'nl', 'od', 'xxd', 'hexdump', 'strings', 'file', 'stat', 'readlink', 'realpath',
  'tar', 'zip', 'unzip', 'gzip', 'gunzip', 'bzip2', 'xz', '7z', '7za',
  'base64', 'openssl', 'md5sum', 'sha256sum', 'shasum', 'cksum', 'get-filehash', 'certutil',
  'curl', 'wget', 'iwr', 'irm', 'invoke-webrequest', 'invoke-restmethod',
  'import-csv', 'import-clixml', 'get-childitem', 'gci', 'ls', 'dir', 'find', 'fc',
  'source', '.', 'read', 'mapfile', 'readarray', 'xargs', 'bat', 'tac', 'rev', 'fold', 'fmt', 'pr', 'split', 'csplit', 'join', 'jq', 'yq',
]);
const VIEW_ONLY_CMDS = new Set([
  ...LOCAL_FILE_READ_CMDS, ...GREP_CMDS, ...LIST_CMDS, ...PRINT_CMDS,
  'findstr', 'select-string', 'sls', 'stat', 'file', 'sha256sum', 'md5sum', 'sha1sum', 'sha512sum', 'b2sum', 'shasum',
  'cksum', 'get-filehash', 'diff', 'cmp', 'fc', 'sort', 'uniq', 'jq', 'bat', 'nl', 'od', 'hexdump', 'xxd',
  'strings', 'test-path', 'realpath', 'readlink',
]);
const POST_DL_DELETE_CMDS = new Set(['rm', 'ri', 'del', 'erase', 'unlink', 'remove-item']);
const POST_DL_COPY_MOVE_CMDS = new Set(['cp', 'copy', 'copy-item', 'cpi', 'mv', 'move', 'move-item', 'mi', 'ren', 'rename', 'rename-item', 'rni']);
const POST_DL_EXTRACT_CMDS = new Set(['unzip', 'tar', 'expand-archive', 'gunzip', 'gzip', 'bunzip2', 'unxz', 'xz', '7z', '7za']);
const POST_DL_EXEC_RUNNERS = new Set([
  'node', 'bun', 'deno', 'tsx', 'ts-node', 'sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'ash', 'csh', 'tcsh', 'mksh', 'nu',
  'python', 'python3', 'py', 'perl', 'ruby', 'php', 'lua', 'java', 'javaw', 'powershell', 'pwsh', 'cmd',
  'cscript', 'wscript', 'mshta', 'msiexec', 'rundll32', 'regsvr32', 'start-process', 'saps', 'invoke-item', 'ii',
  'explorer', 'source', '.', 'eval', 'iex', 'invoke-expression', 'exec', 'make', 'npx', 'npm', 'pnpm', 'yarn',
]);
const SCRIPT_EXT_RE = /\.(?:js|mjs|cjs|ts|mts|cts|jsx|tsx|py|rb|pl|php|sh|bash|zsh|ps1|bat|cmd|exe|com|jar|msi|hta|vbs|vbe|wsf|jse|dll|scr)$/i;
const PS_OUTFILE_FLAG_RE = /^-(?:o|ou|out|outf|outfi|outfil|outfile)$/i;
const PS_OUTFILE_COLON_RE = /^-(?:o|ou|out|outf|outfi|outfil|outfile):(.+)$/i;
const WIN_ONLY_CMDS = new Set([
  'get-content', 'gc', 'type', 'copy', 'move', 'xcopy', 'robocopy', 'del', 'erase', 'rd', 'rmdir',
  'ren', 'rename', 'iwr', 'irm', 'invoke-webrequest', 'invoke-restmethod', 'new-item', 'ni',
  'copy-item', 'cpi', 'set-content', 'add-content', 'ac', 'out-file', 'remove-item', 'ri',
  'move-item', 'mi', 'rename-item', 'rni', 'get-childitem', 'gci', 'dir', 'findstr',
  'select-string', 'sls', 'attrib', 'icacls', 'takeown', 'mklink',
]);

const normCmdName = raw => {
  const s = raw.replace(/['"\x60^]/g, '').replace(/\\/g, '/').toLowerCase();
  const base = s.includes('/') ? s.slice(s.lastIndexOf('/') + 1) : s;
  return base.replace(/\.(?:exe|cmd|bat|com)$/, '');
};
const normCmdEscaped = raw => raw.replace(/['"\x60^\\]/g, '').toLowerCase().replace(/\.(?:exe|cmd|bat|com)$/, '');

// 迭代式扫描配对的 (...)，正确跳过内部单双引号与嵌套 $(...)，线性时间且不递归爆栈。
function scanBalancedParen(str, start) {
  const stack = ['('];
  let i = start;
  const n = str.length;
  while (i < n) {
    const top = stack[stack.length - 1];
    const ch = str[i];
    if (top === "'") {
      if (ch === "'") stack.pop();
      i++;
      continue;
    }
    if (top === '"') {
      if (ch === '\\' && i + 1 < n) { i += 2; continue; }
      if (ch === '"') { stack.pop(); i++; continue; }
      if (ch === '$' && str[i + 1] === '(') { stack.push('('); i += 2; continue; }
      i++;
      continue;
    }
    if (ch === '\\' && i + 1 < n && /[()'"\\]/.test(str[i + 1])) { i += 2; continue; }
    if (ch === "'" || ch === '"') { stack.push(ch); i++; continue; }
    if (ch === '(') { stack.push('('); i++; continue; }
    if (ch === ')') {
      stack.pop();
      if (!stack.length) return i;
      i++;
      continue;
    }
    i++;
  }
  return -1;
}

// 识别 git commit -m "$(cat <<'EOF'\n...\nEOF\n)" 与 "$(cat<<'EOF' ...)" 这种纯文本提交说明 heredoc。
// 要求闭合标记后在 $(...) 内不能有任何额外命令；未加引号的 <<EOF 不允许正文出现 $( / ` / %。
function matchSafeHeredocSubst(raw, pos) {
  const hasOuterQuote = raw[pos] === '"';
  const slice = raw.slice(pos + (hasOuterQuote ? 1 : 0));
  const head = /^\$\(\s*cat\s*<<(-?)\s*(?:'([A-Za-z_][\w-]*)'|"([A-Za-z_][\w-]*)"|\\([A-Za-z_][\w-]*)|([A-Za-z_][\w-]*))[ \t]*\r?\n/.exec(slice);
  if (!head) return null;
  const stripTabs = head[1] === '-';
  const quotedDelim = Boolean(head[2] || head[3] || head[4]);
  const delim = head[2] || head[3] || head[4] || head[5];
  let cur = head[0].length;
  const bodyStart = cur;
  while (cur < slice.length) {
    const nl = slice.indexOf('\n', cur);
    const lineEnd = nl < 0 ? slice.length : nl;
    const rawLine = slice.slice(cur, lineEnd).replace(/\r$/, '');
    const checkLine = stripTabs ? rawLine.replace(/^\t+/, '') : rawLine;
    if (checkLine === delim) {
      const body = slice.slice(bodyStart, cur);
      if (!quotedDelim && /\$|`|%/.test(body)) return null;
      const afterDelim = nl < 0 ? slice.length : nl + 1;
      const tailRe = hasOuterQuote ? /^[ \t\r\n]*\)"/ : /^[ \t\r\n]*\)/;
      const tailM = tailRe.exec(slice.slice(afterDelim));
      if (!tailM) return null;
      return { end: pos + (hasOuterQuote ? 1 : 0) + afterDelim + tailM[0].length };
    }
    if (nl < 0) break;
    cur = nl + 1;
  }
  return null;
}

const IS_UNI_WS = ch => ch === ' ' || ch === '\t' || (ch > '\x7f' && /[\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]/.test(ch));

// 线性扫描整条命令：切分命令段、追踪括号子 shell、heredoc 和重定向、核对引号配对；引号外 Unicode 空白当分隔符。
// 任何不闭合引号、不闭合命令替换、不闭合 heredoc 或引号内嵌套转义都会如实标出。
function tokenizeShell(raw, { isWin = false, cmdMode = false } = {}) {
  const events = [];
  let seg = [], unclosed = false, ambiguousQuote = false, ambiguousSubshell = false;
  let parenDepth = 0, braceDepth = 0;
  const blockStack = [];
  let lastClosedBlock = null;
  let lastCmdEv = null;
  let pendingHeredocs = [];
  let curSegHeredocs = [];
  let i = 0;
  const n = raw.length;
  const markRangePipedOut = range => {
    if (!range) return;
    for (let idx = range.startIdx; idx <= range.endIdx; idx++) {
      if (events[idx] && events[idx].type === 'cmd') events[idx].pipedOut = true;
    }
  };
  const flushSeg = (sepAfter = '') => {
    const isPipe = sepAfter === '|' || sepAfter === '|&';
    if (seg.length) {
      const hasProcSubstOut = seg.some(t => t.isProcSubstOut);
      const ev = {
        type: 'cmd',
        tokens: seg,
        sepAfter,
        pipedOut: isPipe || hasProcSubstOut,
        inGroup: parenDepth > 0 || braceDepth > 0,
        heredocs: [],
      };
      events.push(ev);
      lastCmdEv = ev;
      if (curSegHeredocs.length) {
        for (const hd of curSegHeredocs) { hd.ev = ev; pendingHeredocs.push(hd); }
        curSegHeredocs = [];
      }
      seg = [];
    } else if (curSegHeredocs.length) {
      const ev = {
        type: 'cmd',
        tokens: [],
        sepAfter,
        pipedOut: isPipe,
        inGroup: parenDepth > 0 || braceDepth > 0,
        heredocs: [],
      };
      events.push(ev);
      lastCmdEv = ev;
      for (const hd of curSegHeredocs) { hd.ev = ev; pendingHeredocs.push(hd); }
      curSegHeredocs = [];
    }
  };
  const consumePendingHeredocs = () => {
    if (!pendingHeredocs.length) return;
    const queue = pendingHeredocs;
    pendingHeredocs = [];
    for (const hd of queue) {
      const bodyStart = i;
      let found = false;
      while (i <= n) {
        const lineStart = i;
        const nl = raw.indexOf('\n', i);
        const lineEnd = nl < 0 ? n : nl;
        const rawLine = raw.slice(lineStart, lineEnd).replace(/\r$/, '');
        const checkLine = hd.stripTabs ? rawLine.replace(/^\t+/, '') : rawLine;
        const nextPos = nl < 0 ? n : nl + 1;
        if (checkLine === hd.delim) {
          hd.ev.heredocs.push({
            bodyStart,
            bodyEnd: lineStart,
            fullStart: bodyStart,
            fullEnd: nextPos,
            quotedDelim: hd.quotedDelim,
            body: raw.slice(bodyStart, lineStart),
          });
          i = nextPos;
          found = true;
          break;
        }
        if (nl < 0) { i = n; break; }
        i = nextPos;
      }
      if (!found) { unclosed = true; i = n; break; }
    }
  };

  while (i < n) {
    const c = raw[i];
    if (IS_UNI_WS(c)) { i++; continue; }
    if (c === '\r' || c === '\n') {
      flushSeg('\n');
      if (c === '\r' && raw[i + 1] === '\n') i += 2;
      else i++;
      consumePendingHeredocs();
      continue;
    }
    if (c === ';') {
      flushSeg(';');
      lastClosedBlock = null;
      lastCmdEv = null;
      i++;
      continue;
    }
    if (c === '|' || c === '&') {
      if (c === '&' && raw[i + 1] === '>') {
        // &>file / &>>file 是输出重定向
      } else if (c === '|' && raw[i + 1] !== '|') {
        const isPipeAmp = raw[i + 1] === '&';
        const sep = isPipeAmp ? '|&' : '|';
        if (seg.length || curSegHeredocs.length) {
          flushSeg(sep);
        } else if (lastClosedBlock) {
          markRangePipedOut(lastClosedBlock);
        } else if (lastCmdEv) {
          lastCmdEv.pipedOut = true;
        }
        lastClosedBlock = null;
        lastCmdEv = null;
        i += isPipeAmp ? 2 : 1;
        continue;
      } else {
        const dbl = raw[i + 1] === c;
        flushSeg(dbl ? c + c : c);
        lastClosedBlock = null;
        lastCmdEv = null;
        i += dbl ? 2 : 1;
        continue;
      }
    }
    if (c === '(' && !seg.length) {
      parenDepth++;
      lastClosedBlock = null;
      lastCmdEv = null;
      blockStack.push({ kind: 'paren', startIdx: events.length });
      events.push({ type: 'subshell_open' });
      i++;
      continue;
    }
    if (c === ')') {
      flushSeg(')');
      if (parenDepth > 0) {
        parenDepth--;
        events.push({ type: 'subshell_close' });
        const openFrame = blockStack.length && blockStack[blockStack.length - 1].kind === 'paren' ? blockStack.pop() : null;
        lastClosedBlock = openFrame ? { startIdx: openFrame.startIdx, endIdx: events.length - 1 } : null;
      } else {
        ambiguousSubshell = true;
      }
      lastCmdEv = null;
      i++;
      continue;
    }
    if (c === '{' && !seg.length && (i + 1 === n || /[\s;\r\n]/.test(raw[i + 1]))) {
      braceDepth++;
      lastClosedBlock = null;
      lastCmdEv = null;
      blockStack.push({ kind: 'brace', startIdx: events.length });
      events.push({ type: 'group_open' });
      i++;
      continue;
    }
    if (c === '}' && !seg.length && braceDepth > 0 && (i + 1 === n || /[\s;|&)\r\n]/.test(raw[i + 1]))) {
      braceDepth--;
      events.push({ type: 'group_close' });
      const openFrame = blockStack.length && blockStack[blockStack.length - 1].kind === 'brace' ? blockStack.pop() : null;
      lastClosedBlock = openFrame ? { startIdx: openFrame.startIdx, endIdx: events.length - 1 } : null;
      lastCmdEv = null;
      i++;
      continue;
    }

    // Heredoc：<<EOF / <<'EOF' / <<-EOF（排除 <<< here-string）
    const hdM = /^(?:[0-9])?<<(-?)(?!<)/.exec(raw.slice(i, i + 5));
    if (hdM) {
      const stripTabs = hdM[1] === '-';
      i += hdM[0].length;
      while (i < n && IS_UNI_WS(raw[i])) i++;
      if (i < n && !/[;&|\r\n)]/.test(raw[i])) {
        const dTok = readWord();
        if (dTok && dTok.value) {
          curSegHeredocs.push({
            delim: dTok.value,
            stripTabs,
            quotedDelim: /['"\\]/.test(dTok.raw),
            ev: null,
          });
        }
      }
      continue;
    }

    // 检查重定向操作符：2>&1、1>&2、2>/dev/null、&>>out、>>out、>out、>|out、<>f、<<<in、<in（但保留 <(...) / >(...) 进程替换）
    const isProcSubst = (c === '<' || c === '>') && raw[i + 1] === '(';
    const redirM = !isProcSubst && /^(?:[0-9]&?|[&*])?(?:>>?|>\||<>|<<<|<&|>&|<)/.exec(raw.slice(i, i + 6));
    if (redirM) {
      const op = redirM[0];
      i += op.length;
      if (op.endsWith('>&') || op.endsWith('<&')) {
        // 2>&1 / 1>&2 描述符复制，直接跳过数字目标
        const fdM = /^[0-9-]+/.exec(raw.slice(i, i + 4));
        if (fdM) { i += fdM[0].length; continue; }
      }
      while (i < n && IS_UNI_WS(raw[i])) i++;
      if (i < n && !/[;&|\r\n)]/.test(raw[i])) {
        const tok = readWord();
        if (tok) {
          tok.isRedirTarget = true;
          tok.redirMode = op.includes('>') ? 'out' : 'in';
          tok.isHereString = op.includes('<<<');
          if (tok.isProcSubstOut && !seg.length && lastClosedBlock) {
            markRangePipedOut(lastClosedBlock);
          }
          seg.push(tok);
        }
      }
      continue;
    }

    lastClosedBlock = null;
    const before = i;
    const tok = readWord();
    if (tok) seg.push(tok);
    else if (i === before) i++;
  }
  flushSeg('');
  if (pendingHeredocs.length) unclosed = true;
  if (parenDepth !== 0 || braceDepth !== 0) ambiguousSubshell = true;
  return { events, unclosed, ambiguousQuote, ambiguousSubshell };

  function readWord() {
    const start = i;
    // 整词是 "$(cat <<'EOF'\n...\nEOF\n)" 形态时整体读完，避免正文里的引号干扰词法。
    if (!cmdMode && ((raw[i] === '"' && raw[i + 1] === '$' && raw[i + 2] === '(') || (raw[i] === '$' && raw[i + 1] === '('))) {
      const hd = matchSafeHeredocSubst(raw, i);
      if (hd && (hd.end === n || /[\s;|&)\r\n<>]/.test(raw[hd.end]))) {
        const rawText = raw.slice(start, hd.end);
        i = hd.end;
        const inner = rawText.startsWith('"') ? rawText.slice(1, -1) : rawText;
        return {
          raw: rawText,
          value: inner,
          winValue: inner,
          posixValue: inner,
          start,
          end: i,
          quotedOnly: false,
          hasQuoteChar: rawText.startsWith('"'),
          hasEscapedQuote: false,
          hasEscapedSlash: false,
          hasPosixCharEscape: false,
          hasVarExpand: false,
          hasPctVar: false,
          hasAnsiCQuote: false,
          hasBacktick: false,
          hasTildeUser: false,
          hasCmdMetaInSingleQuote: false,
          safeHeredoc: true,
        };
      }
    }

    let value = '', winValue = '', posixValue = '', quote = '', quoteCount = 0;
    let hasEscapedQuote = false, hasUnquotedPart = false, hasQuoteChar = false, hasEscapedSlash = false;
    let hasPosixCharEscape = false, hasVarExpand = false, hasAnsiCQuote = false, hasBacktick = false;
    let hasCmdMetaInSingleQuote = false, isProcSubst = false, isProcSubstOut = false;
    let inBacktick = false;
    while (i < n) {
      const ch = raw[i];
      if (quote) {
        // 双引号内的 $(...) 拥有独立引号作用域，整体扫完配对括号避免内部引号提前关闭外层双引号。
        if (quote === '"' && ch === '$' && raw[i + 1] === '(') {
          hasVarExpand = true;
          const closeIdx = scanBalancedParen(raw, i + 2);
          if (closeIdx < 0) {
            unclosed = true;
            const tail = raw.slice(i);
            value += tail; winValue += tail; posixValue += tail;
            i = n;
            break;
          }
          const chunk = raw.slice(i, closeIdx + 1);
          value += chunk; winValue += chunk; posixValue += chunk;
          i = closeIdx + 1;
          continue;
        }
        // POSIX 单引号内反斜杠不转义；双引号内转义引号在各壳语义不同，均不视为可豁免纯文本。
        if (quote === '"' && (ch === '\\' || ch === '`' || ch === '^') && raw[i + 1] === '"') {
          hasEscapedQuote = true;
          if (ch === '`') hasBacktick = true;
          const pair = ch + raw[i + 1];
          value += pair; winValue += pair; posixValue += pair;
          i += 2;
          continue;
        }
        if (quote === "'" && (ch === '`' || ch === '^') && raw[i + 1] === "'") {
          hasEscapedQuote = true;
          const pair = ch + raw[i + 1];
          value += pair; winValue += pair; posixValue += pair;
          i += 2;
          continue;
        }
        if (ch === quote) { quote = ''; i++; continue; }
        if (quote === '"' && ch === '$' && i + 1 < n && /[A-Za-z0-9_{(*@?#!-]/.test(raw[i + 1])) hasVarExpand = true;
        if (quote === '"' && ch === '`') hasBacktick = true;
        if (quote === "'" && /[&|;<>\r\n]/.test(ch)) hasCmdMetaInSingleQuote = true;
        value += ch; winValue += ch; posixValue += ch;
        i++;
        continue;
      }
      if (inBacktick) {
        if (ch === '\\' && raw[i + 1] === '`') {
          const pair = ch + raw[i + 1];
          value += pair; winValue += pair; posixValue += pair;
          i += 2;
          continue;
        }
        if (ch === '`') inBacktick = false;
        value += ch; winValue += ch; posixValue += ch;
        i++;
        continue;
      }
      if (IS_UNI_WS(ch) || ch === '\r' || ch === '\n' || ch === ';' || ch === '|' || ch === '&' || ch === ')' || ch === '>' || ch === '<') {
        // 保留 <(...) / >(...) 进程替换作为词的一部分
        if ((ch === '<' || ch === '>') && raw[i + 1] === '(') {
          hasUnquotedPart = true;
          isProcSubst = true;
          if (ch === '>') isProcSubstOut = true;
          const closeIdx = scanBalancedParen(raw, i + 2);
          if (closeIdx < 0) {
            unclosed = true;
            const tail = raw.slice(i);
            value += tail; winValue += tail; posixValue += tail;
            i = n;
            break;
          }
          const chunk = raw.slice(i, closeIdx + 1);
          value += chunk; winValue += chunk; posixValue += chunk;
          i = closeIdx + 1;
          continue;
        }
        break;
      }
      // PowerShell 数组子表达式 @(...) 或 extglob @(...)
      if (!cmdMode && ch === '@' && raw[i + 1] === '(') {
        hasUnquotedPart = true;
        const closeIdx = scanBalancedParen(raw, i + 2);
        if (closeIdx < 0) {
          unclosed = true;
          const tail = raw.slice(i);
          value += tail; winValue += tail; posixValue += tail;
          i = n;
          break;
        }
        const chunk = raw.slice(i, closeIdx + 1);
        value += chunk; winValue += chunk; posixValue += chunk;
        i = closeIdx + 1;
        continue;
      }
      // ANSI-C 引号 $'...' 与本地化引号 $"..."
      if (!cmdMode && ch === '$' && raw[i + 1] === "'") {
        hasUnquotedPart = true;
        hasAnsiCQuote = true;
        hasVarExpand = true;
        let j = i + 2;
        while (j < n) {
          if (raw[j] === '\\' && j + 1 < n) { j += 2; continue; }
          if (raw[j] === "'") break;
          j++;
        }
        if (j >= n) {
          unclosed = true;
          const tail = raw.slice(i);
          value += tail; winValue += tail; posixValue += tail;
          i = n;
          break;
        }
        const chunk = raw.slice(i, j + 1);
        value += chunk; winValue += chunk; posixValue += chunk;
        i = j + 1;
        continue;
      }
      if (!cmdMode && ch === '$' && raw[i + 1] === '"') {
        hasUnquotedPart = true;
        hasAnsiCQuote = true;
        hasVarExpand = true;
        quote = '"';
        quoteCount++;
        hasQuoteChar = true;
        i += 2;
        continue;
      }
      if (ch === '$' && raw[i + 1] === '(') {
        hasUnquotedPart = true;
        hasVarExpand = true;
        const closeIdx = scanBalancedParen(raw, i + 2);
        if (closeIdx < 0) {
          unclosed = true;
          const tail = raw.slice(i);
          value += tail; winValue += tail; posixValue += tail;
          i = n;
          break;
        }
        const chunk = raw.slice(i, closeIdx + 1);
        value += chunk; winValue += chunk; posixValue += chunk;
        i = closeIdx + 1;
        continue;
      }
      if (ch === '$' && i + 1 < n && /[A-Za-z0-9_{(*@?#!-]/.test(raw[i + 1])) {
        hasVarExpand = true;
      }
      if (ch === '`') {
        hasBacktick = true;
        // 判断是 POSIX 反引号命令替换（有配对且内部含命令字符）还是 PowerShell 反引号转义
        const nextTick = raw.indexOf('`', i + 1);
        if (nextTick > i && /\s/.test(raw.slice(i + 1, nextTick))) {
          hasUnquotedPart = true;
          inBacktick = true;
          value += ch; winValue += ch; posixValue += ch;
          i++;
          continue;
        }
        hasUnquotedPart = true;
        value += ch; winValue += ch; posixValue += ch;
        i++;
        continue;
      }
      if (ch === '\\' && i + 1 < n) {
        const nxt = raw[i + 1];
        // Windows 上 \ 是目录分隔符，不能把 cd \; 中的 \; 当成被转义的分号吞掉。
        const isShellPunctEsc = isWin ? /['"\\ /]/.test(nxt) : /[;&|<>'"\\ /]/.test(nxt);
        if (isShellPunctEsc) {
          hasUnquotedPart = true;
          if (nxt === '/') {
            // Git Bash 的 \/ 转义会拼出 /，value/posixValue 保留 POSIX 视图，winValue 保留原始 \/。
            hasEscapedSlash = true;
            value += '/';
            posixValue += '/';
            winValue += '\\/';
          } else {
            value += nxt;
            posixValue += nxt;
            // Windows UNC 路径（\\host\share）不能把两个反斜杠折叠成一个。
            winValue += nxt === '\\' ? '\\\\' : nxt;
          }
          i += 2;
          continue;
        }
        if (/[A-Za-z0-9._-]/.test(nxt)) {
          hasUnquotedPart = true;
          hasPosixCharEscape = true;
          value += '\\' + nxt;
          winValue += '\\' + nxt;
          posixValue += nxt;
          i += 2;
          continue;
        }
      }
      if (ch === '"' || (!cmdMode && ch === "'")) {
        quote = ch;
        quoteCount++;
        hasQuoteChar = true;
        i++;
        continue;
      }
      hasUnquotedPart = true;
      value += ch; winValue += ch; posixValue += ch;
      i++;
    }
    if (quote || inBacktick) unclosed = true;
    if (hasEscapedQuote) ambiguousQuote = true;
    const rawText = raw.slice(start, i);
    // 只有完全由一对干净引号包住、无嵌套转义、无命令替换且不含 cmd 单引号元字符的字面量才可按纯说明文本豁免。
    let quotedOnly = false;
    if (hasQuoteChar && !hasUnquotedPart && quoteCount === 1 && !hasEscapedQuote && !quote && rawText.length >= 2) {
      const q = rawText[0];
      const inner = rawText.slice(1, -1);
      if (q === '"' && !/\$[({]|`|%/.test(inner)) quotedOnly = true;
      if (q === "'" && !/[&|;<>\r\n%]/.test(inner)) quotedOnly = true;
    }
    const hasPctVar = /%[A-Za-z_][A-Za-z0-9_]*%/.test(rawText);
    const hasTildeUser = rawText.startsWith('~') && /^~[^/\\]+/.test(value);
    return i > start ? {
      raw: rawText, value, winValue, posixValue, start, end: i,
      quotedOnly, hasQuoteChar, hasEscapedQuote, hasEscapedSlash, hasPosixCharEscape,
      hasVarExpand, hasPctVar, hasAnsiCQuote, hasBacktick, hasTildeUser, hasCmdMetaInSingleQuote,
      isProcSubst, isProcSubstOut, safeHeredoc: false,
    } : null;
  }
}

function applyMaskRanges(raw, ranges) {
  if (!ranges.length) return raw;
  const sorted = [...ranges].sort((a, b) => a[0] - b[0]);
  let out = '', pos = 0;
  for (const [s, e] of sorted) {
    if (s < pos) continue;
    out += raw.slice(pos, s) + '""';
    pos = e;
  }
  return out + raw.slice(pos);
}

const HAS_SUBST_RAW_RE = /\$\(|[<>@]\(|`/;
// 裁定 2：协议相对网址豁免收回，只留 --base-href / --public-url / --public-path / --asset-prefix 四个。
const PROTO_REL_URL_FLAG_RE = /^--(?:base-href|public-url|public-path|asset-prefix)=\/\/[a-z0-9._-]+(?:\/[^\s\\]*)?$/i;
const PROTO_REL_URL_FLAG_NAME_RE = /^--(?:base-href|public-url|public-path|asset-prefix)$/i;
const PROTO_REL_URL_VAL_RE = /^\/\/[a-z0-9._-]+(?:\/[^\s\\]*)?$/i;
const GIT_REV_TILDE_RE = /^[a-z0-9._@^/-]+~\d+(?:\^\d*|\.{2,3}[a-z0-9._@^/~-]*)?$/i;
const isGitRevTilde = v => typeof v === 'string' && !v.includes('\\') && !/^[./]/.test(v) && !hasDotDotSeg(v) && GIT_REV_TILDE_RE.test(v);

const GREP_BOOL_SHORT = new Set('EFGPivwxcLloqsbHhnTZrRaIUuzy'.split(''));
const RG_BOOL_SHORT = new Set('isSFPvwxcloqnNHhuazL0bpI'.split(''));
const GIT_GREP_BOOL_SHORT = new Set('aIiwvhHnlLcqzEGPFpWokO'.split(''));
const GREP_BOOL_LONG = new Set([
  '--extended-regexp', '--fixed-strings', '--basic-regexp', '--perl-regexp', '--ignore-case',
  '--no-ignore-case', '--invert-match', '--word-regexp', '--line-regexp', '--count',
  '--files-without-match', '--files-with-matches', '--only-matching', '--quiet', '--silent',
  '--no-messages', '--byte-offset', '--with-filename', '--no-filename', '--line-number',
  '--initial-tab', '--null', '--recursive', '--dereference-recursive', '--text', '--null-data',
  '--line-buffered', '--color', '--colour',
]);
const GREP_VAL_LONG = new Set([
  '--max-count', '--after-context', '--before-context', '--context', '--directories',
  '--devices', '--label', '--binary-files', '--exclude', '--exclude-dir', '--include',
]);
const GREP_EQ_LONG = new Set([...GREP_VAL_LONG, '--color', '--colour']);
const RG_BOOL_LONG = new Set([
  '--ignore-case', '--case-sensitive', '--smart-case', '--fixed-strings', '--pcre2',
  '--invert-match', '--word-regexp', '--line-regexp', '--count', '--count-matches',
  '--files-with-matches', '--files-without-match', '--only-matching', '--quiet',
  '--no-messages', '--line-number', '--no-line-number', '--with-filename', '--no-filename',
  '--hidden', '--no-ignore', '--no-ignore-vcs', '--unrestricted', '--multiline',
  '--multiline-dotall', '--vimgrep', '--json', '--heading', '--no-heading', '--follow',
  '--text', '--search-zip', '--null', '--byte-offset', '--pretty', '--no-config',
  '--trim', '--passthru', '--stats', '--column', '--no-column', '--auto-hybrid-regex',
  '--crlf', '--no-unicode', '--mmap', '--no-mmap',
]);
const RG_VAL_LONG = new Set([
  '--max-count', '--after-context', '--before-context', '--context', '--glob', '--iglob',
  '--type', '--type-not', '--type-add', '--threads', '--max-depth', '--max-columns',
  '--encoding', '--replace', '--max-filesize', '--sort', '--sortr', '--colors', '--engine',
  '--pre', '--pre-glob', '--path-separator', '--field-context-separator', '--field-match-separator',
]);
const RG_EQ_LONG = new Set([...RG_VAL_LONG, '--color']);
const GIT_GREP_BOOL_LONG = new Set([
  '--no-index', '--cached', '--untracked', '--recurse-submodules', '--line-number', '--column',
  '--full-name', '--name-only', '--files-with-matches', '--files-without-match', '--count',
  '--ignore-case', '--invert-match', '--word-regexp', '--extended-regexp', '--basic-regexp',
  '--perl-regexp', '--fixed-strings', '--all-match', '--and', '--or', '--not', '--quiet',
  '--heading', '--break', '--show-function', '--function-context', '--color', '--no-color',
  '--text', '--null', '--only-matching',
]);
const GIT_GREP_VAL_LONG = new Set([
  '--max-count', '--after-context', '--before-context', '--context', '--threads', '--max-depth',
]);
const GIT_GREP_EQ_LONG = new Set([...GIT_GREP_VAL_LONG, '--color', '--open-files-in-pager', '--parent-basename']);
const SED_BOOL_SHORT = new Set('nrEsuz'.split(''));
const SED_BOOL_LONG = new Set(['--quiet', '--silent', '--regexp-extended', '--separate', '--unbuffered', '--null-data', '--posix', '--sandbox', '--in-place']);
const AWK_BOOL_SHORT = new Set('bcCgkMnNOPrsSt'.split(''));
const AWK_BOOL_LONG = new Set(['--posix', '--traditional', '--re-interval', '--sandbox', '--characters-as-bytes', '--bignum', '--non-decimal-data', '--optimize', '--csv']);
const JQ_BOOL_SHORT = new Set('rcesSMCnRa'.split(''));
const JQ_BOOL_LONG = new Set(['--raw-output', '--compact-output', '--exit-status', '--slurp', '--sort-keys', '--monochrome-output', '--color-output', '--null-input', '--raw-input', '--ascii-output', '--tab', '--join-output']);

// L5：heredoc 正文免检只留 cat/tee 加输出重定向写文件、git commit -F -、node/python 未指定脚本文件的代码正文。
const LOOP_LEAD_KW = new Set(['do', 'then', 'else', '{']);
// 写出这些文件后再跑对应工具，会隐式执行文件内容
const RUN_WORD = (names) => new RegExp('(?:^|[\\s;&|(])(?:' + names + ')(?=$|[\\s;&|)])', 'i');
const IMPLICIT_RUN_FILES = [
  [/^(?:gnumakefile|makefile|.*\.mk)$/i, RUN_WORD('make|gmake|nmake')],
  [/^(?:package\.json|\.npmrc|\.yarnrc(?:\.yml)?)$/i, RUN_WORD('npm|npx|yarn|pnpm|bun|bunx')],
  [/^justfile$/i, RUN_WORD('just')],
  [/^rakefile$/i, RUN_WORD('rake')],
  [/^(?:pyproject\.toml|setup\.py|setup\.cfg)$/i, RUN_WORD('pip|pip3|uv|poetry|python|python3|py')],
  [/^(?:cargo\.toml|build\.rs)$/i, RUN_WORD('cargo')],
  [/^go\.mod$/i, RUN_WORD('go')],
];
function heredocOutputReused(targets, ev, raw) {
  let rest = String(raw || '');
  for (const hd of ev.heredocs || []) if (hd.body) rest = rest.split(hd.body).join('\n');
  for (const t of targets) {
    if (!t || t === '/dev/null' || /^nul$/i.test(t)) continue;
    const base = t.replace(/^.*[\\/]/, '');
    if (!base) return true;
    for (const [fileRe, runRe] of IMPLICIT_RUN_FILES) {
      if (fileRe.test(base) && runRe.test(rest)) return true;
    }
    const esc = base.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&');
    const hits = rest.match(new RegExp('(?:^|[^A-Za-z0-9_.-])' + esc + '(?![A-Za-z0-9_-])', 'g'));
    if (hits && hits.length > 1) return true;
  }
  return false;
}

function isExemptHeredocCmd(ev, nonRedir, firstIdx, inSubst, raw = '') {
  if (inSubst || ev.pipedOut || ev.inGroup) return false;
  if (ev.tokens.some(t => t.isProcSubst)) return false;
  const uIdx = unwrapCommandIdx(nonRedir, firstIdx);
  if (uIdx >= nonRedir.length || uIdx !== firstIdx) return false;
  if (/['"`$\\^]/.test(nonRedir[uIdx].raw)) return false;
  const cmd = normCmdName(nonRedir[uIdx].raw);
  if (cmd === 'cat' || cmd === 'tee') {
    const targets = ev.tokens.filter(t => t.isRedirTarget && t.redirMode === 'out' && !t.isProcSubst).map(t => t.value);
    if (!targets.length) return false;
    if (cmd === 'tee') {
      for (let k = uIdx + 1; k < nonRedir.length; k++) {
        const v = nonRedir[k].value;
        if (v && !v.startsWith('-')) targets.push(v);
      }
    }
    if (!targets.length) return false;
    return !heredocOutputReused(targets, ev, raw);
  }
  if (cmd === 'git') {
    let j = uIdx + 1;
    while (j < nonRedir.length && nonRedir[j].value.startsWith('-')) {
      const flag = nonRedir[j].value;
      j++;
      if (flag === '-C' || flag === '-c' || flag === '--work-tree' || flag === '--git-dir') j++;
    }
    if (j >= nonRedir.length || nonRedir[j].value.toLowerCase() !== 'commit') return false;
    for (let k = j + 1; k < nonRedir.length; k++) {
      const v = nonRedir[k].value;
      if (v === '--') break;
      if (v === '-F-' || v === '--file=-') return true;
      if ((v === '-F' || v === '--file') && nonRedir[k + 1]?.value === '-') return true;
    }
    return false;
  }
  if (cmd === 'node' || /^python\d*(?:\.\d+)?$|^py$/.test(cmd)) {
    for (let k = uIdx + 1; k < nonRedir.length; k++) {
      const v = nonRedir[k].value;
      if (v === '--') return k + 1 >= nonRedir.length || nonRedir[k + 1].value === '-';
      if (v === '-') return true;
      if (!v.startsWith('-')) return false;
      if (cmd === 'node') {
        if (/^(?:-e|--eval|-p|--print|-pe|-ep)$/.test(v) || /^--(?:eval|print)=/.test(v)) return false;
        if (/^(?:-r|--require|--import|--loader|--conditions|--env-file|--input-type)$/.test(v)) k++;
      } else {
        if (/^-[a-z]*[cm]$/.test(v) || v.startsWith('-c') || v.startsWith('-m')) return false;
        if (/^-[WX]$/.test(v)) k++;
      }
    }
    return true;
  }
  return false;
}

// 标记确认属于「纯说明文字 / 分支名 / 非路径的模式和代码参数」的词：
// - maskedRaw：掩去安全提交说明、纯打印引号字面量与干净分支名（用于规则表和递归替换扫描）
// - uncMaskedRaw：额外掩去 grep/rg/findstr/sed/awk/jq 模式、node -e/python -c 代码、单独 echo 内容、免检 heredoc 正文与 4 个协议相对 URL 选项
const CLEAN_REF_RE = /^[a-z0-9][a-z0-9._/-]*$/i;
function markSafeLiterals(events, raw, { inSubst = false, hasFunction = false } = {}) {
  const ranges = [];
  const uncRanges = [];
  const markNonPath = tok => {
    if (!tok || HAS_SUBST_RAW_RE.test(tok.raw) || tok.hasVarExpand && tok.raw.includes('${')) return;
    tok.skipPathCheck = true;
    uncRanges.push([tok.start, tok.end]);
  };

  for (const ev of events) {
    if (ev.type !== 'cmd') continue;
    const toks = ev.tokens.filter(t => !t.isRedirTarget);
    let idx = 0;
    while (idx < toks.length && (/^[A-Za-z_]\w*=/.test(toks[idx].raw) || PS_ENV_ASSIGN_RE.test(toks[idx].raw))) {
      if (isSafePsEnvAssign(toks[idx].raw)) toks[idx].skipPathCheck = true;
      idx++;
    }
    if (idx >= toks.length) continue;

    // L5：仅对白名单里的纯内容写入 / 代码正文免检 heredoc，且未加引号的 <<EOF 含 $ 或反引号时不免检。
    if (ev.heredocs && ev.heredocs.length) {
      if (!hasFunction && isExemptHeredocCmd(ev, toks, idx, inSubst, raw)) {
        for (const hd of ev.heredocs) {
          if (hd.quotedDelim || (!HAS_SUBST_RAW_RE.test(hd.body) && !hd.body.includes('$'))) {
            uncRanges.push([hd.fullStart, hd.fullEnd]);
          }
        }
      }
    }

    const cmdTok = toks[idx];
    // 命令词带引号拆字、变量或转义时一律不豁免。
    if (/['"`$\\^]/.test(cmdTok.raw)) continue;
    const cmd = normCmdName(cmdTok.raw);

    // 标出本地文件参数位置（如 curl -T / -o / wget -O / cat / 改写类命令），供文字层核对网址外形路径。
    if (LOCAL_FILE_READ_CMDS.has(cmd) || MUTATE_CMDS.has(cmd)) {
      for (let j = idx + 1; j < toks.length; j++) {
        if (!toks[j].value.startsWith('-')) toks[j].isLocalFilePos = true;
      }
    }
    if (cmd === 'curl') {
      for (let j = idx + 1; j < toks.length; j++) {
        const v = toks[j].value;
        if (/^(?:--data-urlencode|--variable)=/.test(v)) {
          toks[j].isLocalFilePos = true;
          toks[j].isCurlAtFile = true;
          continue;
        }
        if (/^(?:-T|--upload-file=)/.test(v) && v.length > 2) {
          toks[j].isLocalFilePos = true;
          toks[j].allowQuotedBrace = true;
          continue;
        }
        if (/^(?:-[TodFKbcDE]|--(?:upload-file|output|output-dir|data(?:-binary|-raw|-ascii|-urlencode)?|json|variable|form|config|cookie(?:-jar)?|dump-header|cert|key|cacert|netrc-file))$/.test(v) && toks[j + 1]) {
          const nextTok = toks[j + 1];
          nextTok.isLocalFilePos = true;
          if (/^(?:-[ocD]|--(?:output|output-dir|cookie-jar|dump-header))$/.test(v)) nextTok.forceMutate = true;
          if (v === '--data-urlencode' || v === '--variable') nextTok.isCurlAtFile = true;
          if (v === '-T' || v === '--upload-file') nextTok.allowQuotedBrace = true;
          j++;
        }
      }
    } else if (cmd === 'wget') {
      for (let j = idx + 1; j < toks.length; j++) {
        const v = toks[j].value;
        if (/^(?:-[OiP]|--(?:output-document|post-file|body-file|input-file|directory-prefix|load-cookies|save-cookies))$/.test(v) && toks[j + 1]) {
          toks[j + 1].isLocalFilePos = true;
          if (/^(?:-[OP]|--(?:output-document|directory-prefix))$/.test(v)) toks[j + 1].forceMutate = true;
          j++;
        }
      }
    } else if (cmd === 'iwr' || cmd === 'irm' || cmd === 'invoke-webrequest' || cmd === 'invoke-restmethod') {
      for (let j = idx + 1; j < toks.length; j++) {
        if (/^-(?:o|ou|out|outf|outfi|outfil|outfile|infile)$/i.test(toks[j].value) && toks[j + 1]) {
          toks[j + 1].isLocalFilePos = true;
          if (/^-(?:o|ou|out|outf|outfi|outfil|outfile)$/i.test(toks[j].value)) toks[j + 1].forceMutate = true;
          j++;
        }
      }
    }

    // 协议相对 URL 选项（仅 --base-href / --public-url / --public-path / --asset-prefix）：不含 .. 与反斜杠时不当网络共享。
    if (!MUTATE_CMDS.has(cmd) && !LOCAL_FILE_READ_CMDS.has(cmd) && !DOWNLOAD_CMDS.has(cmd)) {
      for (let j = idx + 1; j < toks.length; j++) {
        const t = toks[j];
        if (!HAS_SUBST_RAW_RE.test(t.raw) && PROTO_REL_URL_FLAG_RE.test(t.value) && !hasDotDotSeg(t.value)) {
          markNonPath(t);
        } else if (PROTO_REL_URL_FLAG_NAME_RE.test(t.value) && toks[j + 1] &&
            !HAS_SUBST_RAW_RE.test(toks[j + 1].raw) && PROTO_REL_URL_VAL_RE.test(toks[j + 1].value) && !hasDotDotSeg(toks[j + 1].value)) {
          markNonPath(toks[j + 1]);
          j++;
        }
      }
    }

    // L2 + L3 + 简单形状原则：echo / printf / Write-Output 仅作为单独一条无管道/无组/无子壳/无重定向/无 heredoc 的命令，
    // 且参数本身不含 $、反引号、${、@(...)、转义空白、<>|;& 与未加引号通配时才享受免检。
    if (PRINT_CMDS.has(cmd)) {
      const isStandalonePrint = !inSubst && !ev.pipedOut && !ev.inGroup &&
        events.length === 1 && !ev.heredocs.length && !ev.tokens.some(x => x.isRedirTarget || x.isProcSubst);
      if (isStandalonePrint) {
        for (let j = idx + 1; j < toks.length; j++) {
          const t = toks[j];
          if (t.hasCmdMetaInSingleQuote) continue;
          const isCleanSimple = !t.raw.includes('$') && !t.raw.includes('`') && !t.raw.includes('@(') &&
            !/[<>|;&]/.test(t.value) && !/[<>|;&]/.test(t.raw) && !/\\\s/.test(t.raw) &&
            (t.quotedOnly || !hasGlobChars(t.value));
          if (isCleanSimple) {
            t.skipPathCheck = true;
            uncRanges.push([t.start, t.end]);
            if (t.quotedOnly) ranges.push([t.start, t.end]);
          } else if (t.hasQuoteChar && HAS_SUBST_RAW_RE.test(t.raw) && !/[<>|;&]/.test(t.value) && !/\\\s/.test(t.raw)) {
            // 单独打印里的 "$(date) done"：仍照常提取替换并走路径/${...}核对，只跳过把整段引号词当独立命令词再判。
            t.skipQuoteCmdRecurse = true;
          }
        }
      }
      continue;
    }

    // M1：grep / rg / git grep 仅在前面的选项全部认识时豁免模式参数；遇不认识、缩写、无模式选项或连写含 e/f 时本段取消豁免。
    const markGrepArgs = (startK, mode) => {
      const boolShort = mode === 'rg' ? RG_BOOL_SHORT : mode === 'git-grep' ? GIT_GREP_BOOL_SHORT : GREP_BOOL_SHORT;
      const boolLong = mode === 'rg' ? RG_BOOL_LONG : mode === 'git-grep' ? GIT_GREP_BOOL_LONG : GREP_BOOL_LONG;
      const valLong = mode === 'rg' ? RG_VAL_LONG : mode === 'git-grep' ? GIT_GREP_VAL_LONG : GREP_VAL_LONG;
      const eqLong = mode === 'rg' ? RG_EQ_LONG : mode === 'git-grep' ? GIT_GREP_EQ_LONG : GREP_EQ_LONG;
      const valShort = mode === 'rg' ? /^-(?:m|A|B|C|g|t|T|j|M|E|r)$/ : mode === 'git-grep' ? /^-(?:m|A|B|C)$/ : /^-(?:m|A|B|C|d|D)$/;
      const toMark = [];
      let sawPattern = false;
      let flagsEnded = false;
      for (let k = startK; k < toks.length; k++) {
        const v = toks[k].value;
        if (!flagsEnded && v === '--') { flagsEnded = true; continue; }
        if (!flagsEnded && v.startsWith('-') && v.length > 1) {
          if (v === '-e' || v === '--regexp') {
            sawPattern = true;
            if (toks[k + 1]) toMark.push(toks[++k]);
            continue;
          }
          if (v.startsWith('--regexp=')) {
            sawPattern = true;
            toMark.push(toks[k]);
            continue;
          }
          if (v === '-f' || v === '--file' || v === '--exclude-from' || v === '--ignore-file') {
            if (v === '-f' || v === '--file') sawPattern = true;
            k++;
            continue;
          }
          if (/^--(?:file|exclude-from|ignore-file)=/.test(v)) {
            if (v.startsWith('--file=')) sawPattern = true;
            continue;
          }
          if (v.startsWith('--')) {
            const eq = v.indexOf('=');
            if (eq > 0) {
              if (eqLong.has(v.slice(0, eq))) continue;
              return; // 不认识或缩写的 --opt=val，整段取消豁免
            }
            if (mode === 'rg' && v === '--color' && toks[k + 1] && /^(?:always|auto|never|ansi)$/i.test(toks[k + 1].value)) {
              k++;
              continue;
            }
            if (boolLong.has(v)) continue;
            if (valLong.has(v) && toks[k + 1]) { k++; continue; }
            return; // 包含 --files / --type-list 及不认识/缩写长选项，整段取消豁免
          }
          // 短选项：单字母值选项、或全为已知布尔字母的连写（连写含 e/f 或未知字母一律取消豁免）
          if (valShort.test(v)) {
            if (toks[k + 1]) k++;
            continue;
          }
          const letters = v.slice(1);
          if (/[ef]/.test(letters)) return;
          for (const ch of letters) {
            if (!boolShort.has(ch)) return;
          }
          continue;
        }
        if (!sawPattern) {
          sawPattern = true;
          toMark.push(toks[k]);
        }
      }
      for (const t of toMark) markNonPath(t);
    };

    if (GREP_CMDS.has(cmd)) {
      markGrepArgs(idx + 1, cmd === 'rg' ? 'rg' : 'grep');
      continue;
    }
    if (cmd === 'findstr') {
      const toMark = [];
      let sawPattern = false;
      let cancel = false;
      for (let k = idx + 1; k < toks.length; k++) {
        const v = toks[k].value;
        if (v.startsWith('/') || v.startsWith('-')) {
          if (/^[-/]c:/i.test(v)) { sawPattern = true; toMark.push(toks[k]); continue; }
          if (/^[-/]g:/i.test(v)) { sawPattern = true; continue; }
          if (/^[-/][df]:/i.test(v)) continue;
          if (/^[-/](?:[belrsixvnmop]+|offline|a:[0-9a-f]{1,2})$/i.test(v)) continue;
          cancel = true;
          break;
        }
        if (!sawPattern) {
          sawPattern = true;
          toMark.push(toks[k]);
        }
      }
      if (!cancel) for (const t of toMark) markNonPath(t);
      continue;
    }
    if (cmd === 'sed') {
      const toMark = [];
      let sawScript = false;
      let flagsEnded = false;
      let cancel = false;
      for (let k = idx + 1; k < toks.length; k++) {
        const v = toks[k].value;
        if (!flagsEnded && v === '--') { flagsEnded = true; continue; }
        if (!flagsEnded && v.startsWith('-') && v.length > 1) {
          if (v === '-e' || v === '--expression') {
            sawScript = true;
            if (toks[k + 1]) toMark.push(toks[++k]);
            continue;
          }
          if (v.startsWith('--expression=')) {
            sawScript = true;
            toMark.push(toks[k]);
            continue;
          }
          if (v === '-f' || v === '--file') { sawScript = true; k++; continue; }
          if (v.startsWith('--file=')) { sawScript = true; continue; }
          if (v === '-i' || v === '--in-place' || /^--in-place=/.test(v) || /^-i[^\s/\\]*$/.test(v)) continue;
          if ((v === '-l' || v === '--line-length') && toks[k + 1] && /^\d+$/.test(toks[k + 1].value)) { k++; continue; }
          if (v.startsWith('--')) {
            if (SED_BOOL_LONG.has(v)) continue;
            cancel = true;
            break;
          }
          const letters = v.slice(1);
          if (/[ef]/.test(letters)) { cancel = true; break; }
          let ok = true;
          for (const ch of letters) if (!SED_BOOL_SHORT.has(ch)) { ok = false; break; }
          if (!ok) { cancel = true; break; }
          continue;
        }
        if (!sawScript) {
          sawScript = true;
          toMark.push(toks[k]);
        }
      }
      if (!cancel) for (const t of toMark) markNonPath(t);
      continue;
    }
    if (AWK_CMDS.has(cmd)) {
      const toMark = [];
      let sawProg = false;
      let flagsEnded = false;
      let cancel = false;
      for (let k = idx + 1; k < toks.length; k++) {
        const v = toks[k].value;
        if (!flagsEnded && v === '--') { flagsEnded = true; continue; }
        if (!flagsEnded && v.startsWith('-') && v.length > 1) {
          if (v === '-F' || v === '--field-separator') {
            if (toks[k + 1]) toMark.push(toks[++k]);
            continue;
          }
          if (v.startsWith('--field-separator=') || (v.startsWith('-F') && v.length > 2)) {
            toMark.push(toks[k]);
            continue;
          }
          if (v === '-f' || v === '--file') { sawProg = true; k++; continue; }
          if (v.startsWith('--file=')) { sawProg = true; continue; }
          if (v === '-v' || v === '--assign') { k++; continue; }
          if (v.startsWith('--assign=')) continue;
          if (v.startsWith('--')) {
            if (AWK_BOOL_LONG.has(v)) continue;
            cancel = true;
            break;
          }
          const letters = v.slice(1);
          if (/[efiov]/.test(letters)) { cancel = true; break; }
          let ok = true;
          for (const ch of letters) if (!AWK_BOOL_SHORT.has(ch)) { ok = false; break; }
          if (!ok) { cancel = true; break; }
          continue;
        }
        if (!sawProg) {
          sawProg = true;
          toMark.push(toks[k]);
        }
      }
      if (!cancel) for (const t of toMark) markNonPath(t);
      continue;
    }
    if (cmd === 'jq') {
      const toMark = [];
      let sawFilter = false;
      let flagsEnded = false;
      let cancel = false;
      for (let k = idx + 1; k < toks.length; k++) {
        const v = toks[k].value;
        if (!flagsEnded && v === '--') { flagsEnded = true; continue; }
        if (!flagsEnded && v.startsWith('-') && v.length > 1) {
          if (v === '-f' || v === '--from-file') { sawFilter = true; k++; continue; }
          if (v === '--arg' || v === '--argjson' || v === '--rawfile' || v === '--slurpfile') { k += 2; continue; }
          if (v.startsWith('--')) {
            if (JQ_BOOL_LONG.has(v)) continue;
            cancel = true;
            break;
          }
          const letters = v.slice(1);
          if (letters.includes('f')) { cancel = true; break; }
          let ok = true;
          for (const ch of letters) if (!JQ_BOOL_SHORT.has(ch)) { ok = false; break; }
          if (!ok) { cancel = true; break; }
          continue;
        }
        if (!sawFilter) {
          sawFilter = true;
          toMark.push(toks[k]);
        }
      }
      if (!cancel) for (const t of toMark) markNonPath(t);
      continue;
    }
    if (cmd === 'node') {
      for (let k = idx + 1; k < toks.length; k++) {
        const v = toks[k].value;
        if (v === '--') break;
        if (v === '-e' || v === '--eval' || v === '-p' || v === '--print' || v === '-pe' || v === '-ep') {
          if (toks[k + 1]) markNonPath(toks[++k]);
          continue;
        }
        if (/^--(?:eval|print)=/.test(v)) { markNonPath(toks[k]); continue; }
        if (/^(?:-r|--require|--import|--loader|--conditions|--env-file|--input-type)$/.test(v)) { k++; continue; }
        if (!v.startsWith('-')) break;
      }
      continue;
    }
    if (/^python\d*(?:\.\d+)?$|^py$/.test(cmd)) {
      for (let k = idx + 1; k < toks.length; k++) {
        const v = toks[k].value;
        if (v === '--') break;
        if (/^-[a-z]*c$/.test(v)) {
          if (toks[k + 1]) markNonPath(toks[++k]);
          break;
        }
        if (v.startsWith('-c') && v.length > 2) { markNonPath(toks[k]); break; }
        if (!v.startsWith('-')) break;
      }
      continue;
    }
    if (cmd === 'perl' || cmd === 'ruby') {
      for (let k = idx + 1; k < toks.length; k++) {
        const v = toks[k].value;
        if (v === '--') break;
        if (v === '-e' || v === '-E') {
          if (toks[k + 1]) markNonPath(toks[++k]);
          continue;
        }
        if (!v.startsWith('-')) break;
      }
      continue;
    }
    if (cmd === 'php') {
      for (let k = idx + 1; k < toks.length; k++) {
        const v = toks[k].value;
        if (v === '--') break;
        if (v === '-r') {
          if (toks[k + 1]) markNonPath(toks[++k]);
          break;
        }
        if (!v.startsWith('-')) break;
      }
      continue;
    }

    if (cmd === 'git') {
      let j = idx + 1;
      while (j < toks.length && toks[j].value.startsWith('-')) {
        const flag = toks[j].value;
        j++;
        if (flag === '-C' || flag === '-c' || flag === '--work-tree' || flag === '--git-dir') j++;
      }
      if (j >= toks.length) continue;
      const sub = toks[j].value.toLowerCase();
      if (sub === 'grep') {
        markGrepArgs(j + 1, 'git-grep');
        for (let k = j + 1; k < toks.length; k++) {
          if (toks[k].value === '--') break;
          if (!toks[k].skipPathCheck && isGitRevTilde(toks[k].value)) toks[k].isGitRev = true;
        }
        continue;
      }
      if (['log', 'diff', 'show', 'rev-parse', 'rebase', 'reset', 'cherry-pick', 'revert', 'bisect', 'branch', 'tag', 'checkout', 'switch', 'merge', 'format-patch', 'range-diff', 'shortlog', 'rev-list', 'describe', 'blame'].includes(sub)) {
        for (let k = j + 1; k < toks.length; k++) {
          const v = toks[k].value;
          if (v === '--') break;
          if (isGitRevTilde(v)) toks[k].isGitRev = true;
          if (['log', 'show', 'diff', 'rev-list', 'shortlog'].includes(sub) && !HAS_SUBST_RAW_RE.test(toks[k].raw)) {
            if (/^--(?:format|pretty|grep|author|since|until|date)=/.test(v) && !hasDotDotSeg(v)) {
              markNonPath(toks[k]);
            } else if (/^--(?:format|pretty|grep|author|since|until|date)$/.test(v) && toks[k + 1] && !HAS_SUBST_RAW_RE.test(toks[k + 1].raw) && !hasDotDotSeg(toks[k + 1].value)) {
              markNonPath(toks[++k]);
            }
          }
        }
      }
      if (['commit', 'tag', 'merge', 'stash', 'notes', 'revert'].includes(sub)) {
        for (let k = j + 1; k < toks.length; k++) {
          const v = toks[k].value;
          if (v === '--') break;
          if ((v === '-m' || v === '--message' || /^-[a-z]*m$/i.test(v)) && toks[k + 1] && (toks[k + 1].quotedOnly || !hasFunction && toks[k + 1].safeHeredoc)) {
            toks[k + 1].skipPathCheck = true;
            toks[k + 1].skipSubstCheck = true;
            ranges.push([toks[k + 1].start, toks[k + 1].end]);
            uncRanges.push([toks[k + 1].start, toks[k + 1].end]);
            k++;
          } else if (/^--message=/.test(toks[k].raw)) {
            const eq = toks[k].raw.indexOf('=');
            const valRaw = toks[k].raw.slice(eq + 1);
            const hd = !hasFunction && matchSafeHeredocSubst(raw, toks[k].start + eq + 1);
            if ((hd && hd.end === toks[k].end) ||
                (valRaw.length >= 2 && (valRaw[0] === '"' && valRaw.at(-1) === '"' && !/\\"|`"|\^"|\$[({]|`|%/.test(valRaw.slice(1, -1)) ||
                valRaw[0] === "'" && valRaw.at(-1) === "'" && !/\\'|`'|\^'|[&|;<>\r\n%]/.test(valRaw.slice(1, -1))))) {
              toks[k].skipPathCheck = true;
              toks[k].skipSubstCheck = true;
              ranges.push([toks[k].start + eq + 1, toks[k].end]);
              uncRanges.push([toks[k].start + eq + 1, toks[k].end]);
            }
          }
        }
      } else if (sub === 'checkout') {
        for (let k = j + 1; k < toks.length; k++) {
          const v = toks[k].value;
          if (v === '--') break;
          if ((v === '-b' || v === '-B' || v === '--orphan') && toks[k + 1]) {
            const ref = toks[k + 1];
            if (!ref.raw.includes('$') && !ref.raw.includes('`') && CLEAN_REF_RE.test(ref.value) && !ref.value.includes('..')) {
              ref.skipPathCheck = true;
              ranges.push([ref.start, ref.end]);
              uncRanges.push([ref.start, ref.end]);
            }
            k++;
          }
        }
      } else if (sub === 'switch' || sub === 'branch') {
        for (let k = j + 1; k < toks.length; k++) {
          const v = toks[k].value;
          if (v === '--') break;
          if (v.startsWith('-')) continue;
          const ref = toks[k];
          if (!ref.raw.includes('$') && !ref.raw.includes('`') && CLEAN_REF_RE.test(ref.value) && !ref.value.includes('..')) {
            ref.skipPathCheck = true;
            ranges.push([ref.start, ref.end]);
            uncRanges.push([ref.start, ref.end]);
          }
        }
      } else if (sub === 'push') {
        for (let k = j + 1; k < toks.length; k++) {
          const v = toks[k].value;
          if (v === '--') break;
          if (v.startsWith('-')) continue;
          const ref = toks[k];
          // 只跳过干净分支名/远端名，不掩盖 git push 规则表（:main / +main / -f 仍由规则表检查）。
          if (!ref.raw.includes('$') && !ref.raw.includes('`') && CLEAN_REF_RE.test(ref.value) && !ref.value.includes('..')) {
            ref.skipPathCheck = true;
          }
        }
      }
    }
  }
  return {
    maskedRaw: applyMaskRanges(raw, ranges),
    uncMaskedRaw: applyMaskRanges(raw, uncRanges),
  };
}

// L7 + M5：检查下载器（curl/wget/iwr 等，含嵌套 bash -c 与管道 tee/cat>/Out-File 及 cp/mv 衍生文件）写出的文件
// 是否在后面被运行；对下载文件做解压、mv、rm、校验放行，但同一行解压后再运行任何脚本文件一律拦。
function checkDownloadAndExec(events, raw = '', { isWin = false } = {}) {
  const downloadedExact = new Set();
  const downloadedCmd = new Set();
  const downloadedStem = new Set();
  const downloadedBases = new Set();
  let extractedDownloaded = false;
  let hasWildcardDownload = false;

  const cleanDlPath = rawName => {
    if (!rawName) return '';
    return stripWinTrail(String(rawName).replace(/['"\x60^]/g, '').replace(/\\/g, '/'))
      .trim()
      .replace(/^\.\//, '')
      .toLowerCase();
  };
  const addName = rawName => {
    const norm = cleanDlPath(rawName);
    if (!norm || norm === '-' || norm === '/dev/null' || norm === 'nul') return;
    downloadedExact.add(norm);
    downloadedCmd.add(norm);
    const base = norm.includes('/') ? norm.slice(norm.lastIndexOf('/') + 1) : norm;
    if (base) {
      downloadedExact.add(base);
      downloadedCmd.add(base);
      downloadedBases.add(base);
      if (SCRIPT_EXT_RE.test(base)) {
        const stem = base.replace(SCRIPT_EXT_RE, '');
        if (stem && stem !== base) {
          downloadedCmd.add(stem);
          downloadedStem.add(stem);
        }
        const normStem = norm.replace(SCRIPT_EXT_RE, '');
        if (normStem && normStem !== norm) {
          downloadedCmd.add(normStem);
          downloadedStem.add(normStem);
        }
      }
    }
  };
  const normRefParts = rawVal => {
    const out = [];
    const s = String(rawVal || '').replace(/[\x60^]/g, '').replace(/\\/g, '/').toLowerCase();
    for (const piece of s.split(/[,;=()'"]/)) {
      const p = stripWinTrail(piece).trim().replace(/^\.\//, '');
      if (!p) continue;
      out.push(p);
      const base = p.includes('/') ? p.slice(p.lastIndexOf('/') + 1) : p;
      if (base && base !== p) out.push(base);
    }
    return out;
  };
  const referencesDownloaded = (tokens, { allowStem = false } = {}) => {
    if (!downloadedExact.size) return false;
    for (const tok of tokens) {
      for (const src of [tok.winValue || tok.value, tok.raw]) {
        for (const part of normRefParts(src)) {
          if (downloadedExact.has(part)) return true;
          if (allowStem && downloadedStem.has(part)) return true;
          if (hasGlobChars(part)) {
            const pBase = part.includes('/') ? part.slice(part.lastIndexOf('/') + 1) : part;
            for (const dlBase of downloadedBases) {
              if (globSegMatches(pBase, dlBase)) return true;
            }
          }
        }
      }
    }
    return false;
  };
  const isSafeExtractCmd = (cmd, args) => {
    if (!POST_DL_EXTRACT_CMDS.has(cmd)) return false;
    if (cmd === 'unzip' || cmd === 'expand-archive' || cmd === 'gunzip' || cmd === 'bunzip2' || cmd === 'unxz') return true;
    if (cmd === 'tar') {
      if (args.some(t => /^--(?:to-command|checkpoint-action)(?:=|$)/.test(t.value))) return false;
      return args.some((t, i) => {
        const v = t.value;
        if (v === '--extract' || v === '--get' || v === '-x') return true;
        if (/^-[a-zA-Z]*x[a-zA-Z]*$/.test(v)) return true;
        if (i === 0 && /^[a-zA-Z]*x[a-zA-Z]*$/.test(v)) return true;
        return false;
      });
    }
    if (cmd === 'gzip' || cmd === 'xz') {
      return args.some(t => /^-(?:[a-zA-Z]*d[a-zA-Z]*|-decompress|-uncompress)$/.test(t.value));
    }
    if (cmd === '7z' || cmd === '7za') {
      return args.some(t => t.value === 'x' || t.value === 'e');
    }
    return false;
  };
  const getCopyMoveDest = args => {
    let dest = '';
    const positionals = [];
    for (let k = 0; k < args.length; k++) {
      const v = args[k].value;
      if (/^-(?:dest(?:ination)?|newname)$/i.test(v) && args[k + 1]) { dest = args[++k].value; continue; }
      if (/^-(?:dest(?:ination)?|newname):(.+)$/i.test(v)) { dest = v.slice(v.indexOf(':') + 1); continue; }
      if (v.startsWith('-')) continue;
      positionals.push(v);
    }
    if (!dest && positionals.length >= 2) dest = positionals[positionals.length - 1];
    return { dest, sources: positionals.slice(0, -1) };
  };

  const HAS_DL_KEYWORD_RE = /\b(?:curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod|bitsadmin|certutil|start-bitstransfer|aria2c|http)\b/i;
  let nestedCalls = 0;

  const processEvents = (evList, evRaw, nestedDepth = 0) => {
    let pipeHasDownload = false;
    for (const ev of evList) {
      if (ev.type !== 'cmd') continue;
      const nonRedir = ev.tokens.filter(t => !t.isRedirTarget);
      const cmdIdx = unwrapCommandIdx(nonRedir, 0);
      const cmdTok = cmdIdx < nonRedir.length ? nonRedir[cmdIdx] : null;
      const cmd = cmdTok ? normCmdName(cmdTok.raw) : '';
      const cmdArgs = cmdTok ? nonRedir.slice(cmdIdx + 1) : [];
      const isRunnerCmd = POST_DL_EXEC_RUNNERS.has(cmd) || /^python\d+(?:\.\d+)?$/.test(cmd);
      const isDirectExecPath = Boolean(cmdTok && (/[\\/]/.test(cmdTok.value) || SCRIPT_EXT_RE.test(stripWinTrail(cmdTok.value))));

      let nextPipeHasDownload = false;
      const refsDlExact = referencesDownloaded(ev.tokens, { allowStem: false });
      const refsDlWithStem = refsDlExact || referencesDownloaded(ev.tokens, { allowStem: true });

      // 1) 解压下载包或使用 curl -JO 后，同一行再运行任何脚本/程序一律拦
      if ((extractedDownloaded || hasWildcardDownload) && (isRunnerCmd || isDirectExecPath)) {
        return HIDDEN;
      }

      // 2) 检查是否直接执行下载文件或用非安全命令处理下载文件
      if (downloadedCmd.size) {
        if (cmdTok) {
          const invoked = cleanDlPath(cmdTok.raw);
          const invokedBase = invoked.includes('/') ? invoked.slice(invoked.lastIndexOf('/') + 1) : invoked;
          const invokedNoExt = invokedBase.replace(SCRIPT_EXT_RE, '');
          if (downloadedCmd.has(invoked) || downloadedCmd.has(invokedBase) || (invokedNoExt && downloadedCmd.has(invokedNoExt))) {
            return HIDDEN;
          }
        }
        const isSafeCertutilHash = cmd === 'certutil' &&
          cmdArgs.some(t => /^[-/]hashfile$/i.test(t.value)) &&
          !cmdArgs.some(t => /^[-/](?:decode(?:hex)?|urlcache)$/i.test(t.value));
        const isPipeSaveCmd = pipeHasDownload && (cmd === 'tee' || cmd === 'out-file' || cmd === 'set-content' || cmd === 'add-content' || cmd === 'ac' || cmd === 'dd');
        const isSafePostDl = VIEW_ONLY_CMDS.has(cmd) ||
          isSafeCertutilHash ||
          POST_DL_DELETE_CMDS.has(cmd) ||
          POST_DL_COPY_MOVE_CMDS.has(cmd) ||
          isSafeExtractCmd(cmd, cmdArgs) ||
          isPipeSaveCmd;

        if (!isSafePostDl && refsDlWithStem) {
          return HIDDEN;
        }
        if (isSafeExtractCmd(cmd, cmdArgs) && refsDlExact) {
          extractedDownloaded = true;
        }
        // cp / mv 产出的新文件同样继承下载标记
        if (POST_DL_COPY_MOVE_CMDS.has(cmd) && refsDlExact) {
          const { dest, sources } = getCopyMoveDest(cmdArgs);
          if (dest) {
            addName(dest);
            if (dest.endsWith('/') || dest.endsWith('\\') || !dest.includes('.')) {
              const cleanDest = dest.replace(/[\\/]+$/, '');
              for (const src of sources) {
                const sNorm = cleanDlPath(src);
                const sBase = sNorm.includes('/') ? sNorm.slice(sNorm.lastIndexOf('/') + 1) : sNorm;
                if (sBase && downloadedExact.has(sBase)) addName(cleanDest + '/' + sBase);
              }
            }
          }
        }
        // cat a.js > b.js / sort a.jar > b.jar / type a.txt > b.bat / cat a.js | tee b.js 产出的文件也算下载文件
        if (refsDlExact) {
          for (const tok of ev.tokens) {
            if (tok.isRedirTarget && tok.redirMode === 'out') addName(tok.value);
          }
          if (ev.pipedOut) nextPipeHasDownload = true;
        }
      }

      // 3) 接收上游下载管道写出到本地文件（curl ... | tee a.js、| Out-File a.js、| cat > a.js、| dd of=a.js）
      if (pipeHasDownload) {
        for (const tok of ev.tokens) {
          if (tok.isRedirTarget && tok.redirMode === 'out') addName(tok.value);
        }
        if (cmd === 'tee') {
          for (const t of cmdArgs) {
            if (!t.value.startsWith('-')) addName(t.value);
          }
          if (ev.pipedOut) nextPipeHasDownload = true;
        } else if (cmd === 'out-file' || cmd === 'set-content' || cmd === 'add-content' || cmd === 'ac') {
          let sawPath = false;
          for (let k = 0; k < cmdArgs.length; k++) {
            const v = cmdArgs[k].value;
            if (/^-(?:filep\w*|pa(?:th?)?|lit(?:eralpath?)?)$/i.test(v) && cmdArgs[k + 1]) {
              addName(cmdArgs[++k].value);
              sawPath = true;
              break;
            }
            if (/^-(?:filep\w*|pa(?:th?)?|lit(?:eralpath?)?):(.+)$/i.test(v)) {
              addName(v.slice(v.indexOf(':') + 1));
              sawPath = true;
              break;
            }
          }
          if (!sawPath) {
            const firstPos = cmdArgs.find(t => !t.value.startsWith('-'));
            if (firstPos) addName(firstPos.value);
          }
        } else if (cmd === 'dd') {
          for (const t of cmdArgs) {
            if (/^of=/i.test(t.value)) addName(t.value.slice(3));
          }
        } else if (VIEW_ONLY_CMDS.has(cmd) && ev.pipedOut) {
          nextPipeHasDownload = true;
        }
      }

      // 4) 记录当前命令的下载产物
      const isHttpDownload = cmd === 'http' && cmdArgs.some(t => t.value === '--download' || t.value === '-d');
      if (DOWNLOAD_CMDS.has(cmd) || isHttpDownload) {
        let wroteToFile = false;
        for (const tok of ev.tokens) {
          if (tok.isRedirTarget && tok.redirMode === 'out') { addName(tok.value); wroteToFile = true; }
        }
        if (cmd === 'curl') {
          for (let k = cmdIdx + 1; k < nonRedir.length; k++) {
            const v = nonRedir[k].value;
            if ((/^-[a-zA-Z]*o$/.test(v) || v === '--output') && nonRedir[k + 1]) {
              const outFile = nonRedir[++k].value;
              if (outFile !== '-') { addName(outFile); wroteToFile = true; }
              continue;
            }
            if (/^-o(.+)$/.test(v)) { addName(v.slice(2)); wroteToFile = true; continue; }
            if (v.startsWith('--output=')) {
              const outFile = v.slice('--output='.length);
              if (outFile !== '-') { addName(outFile); wroteToFile = true; }
              continue;
            }
            if (/^-[a-zA-Z]*O[a-zA-Z]*$/.test(v) || v === '--remote-name' || v === '--remote-name-all') {
              wroteToFile = true;
              if (/^-[a-zA-Z]*J[a-zA-Z]*$/.test(v)) hasWildcardDownload = true;
              for (const t of nonRedir.slice(cmdIdx + 1)) {
                if (isUrl(t.value)) {
                  const seg = t.value.split(/[?#]/)[0].split('/').pop();
                  if (seg) addName(seg);
                }
              }
            } else if (/^-[a-zA-Z]*J[a-zA-Z]*$/.test(v) || v === '--remote-header-name') {
              hasWildcardDownload = true;
            }
          }
          if (ev.pipedOut && !wroteToFile) nextPipeHasDownload = true;
        } else if (cmd === 'wget') {
          let wgetDir = '';
          let hasDashO = false;
          let dashOStdout = false;
          for (let k = cmdIdx + 1; k < nonRedir.length; k++) {
            const v = nonRedir[k].value;
            if ((v === '-P' || v === '--directory-prefix') && nonRedir[k + 1]) { wgetDir = nonRedir[++k].value.replace(/[\\/]+$/, ''); continue; }
            if (v.startsWith('--directory-prefix=')) { wgetDir = v.slice('--directory-prefix='.length).replace(/[\\/]+$/, ''); continue; }
            if ((/^-[a-zA-Z]*O$/.test(v) || v === '--output-document') && nonRedir[k + 1]) {
              hasDashO = true;
              const outFile = nonRedir[++k].value;
              if (outFile === '-') dashOStdout = true;
              else addName(outFile);
              continue;
            }
            if (/^-O(.+)$/.test(v)) {
              hasDashO = true;
              const outFile = v.slice(2);
              if (outFile === '-') dashOStdout = true;
              else addName(outFile);
              continue;
            }
            if (v.startsWith('--output-document=')) {
              hasDashO = true;
              const outFile = v.slice('--output-document='.length);
              if (outFile === '-') dashOStdout = true;
              else addName(outFile);
              continue;
            }
          }
          if (!hasDashO) {
            for (const t of nonRedir.slice(cmdIdx + 1)) {
              if (isUrl(t.value)) {
                const seg = t.value.split(/[?#]/)[0].split('/').pop();
                if (seg) {
                  addName(seg);
                  if (wgetDir) addName(wgetDir + '/' + seg);
                }
              }
            }
          }
          if (ev.pipedOut && dashOStdout) nextPipeHasDownload = true;
        } else if (cmd === 'iwr' || cmd === 'irm' || cmd === 'invoke-webrequest' || cmd === 'invoke-restmethod') {
          for (let k = cmdIdx + 1; k < nonRedir.length; k++) {
            const v = nonRedir[k].value;
            if (PS_OUTFILE_FLAG_RE.test(v) && nonRedir[k + 1]) { addName(nonRedir[++k].value); wroteToFile = true; continue; }
            const colM = PS_OUTFILE_COLON_RE.exec(v);
            if (colM) { addName(colM[1]); wroteToFile = true; continue; }
          }
          if (ev.pipedOut && !wroteToFile) nextPipeHasDownload = true;
        } else if (cmd === 'start-bitstransfer') {
          let sawDest = false;
          for (let k = cmdIdx + 1; k < nonRedir.length; k++) {
            const v = nonRedir[k].value;
            if (/^-d(?:e(?:s(?:t(?:i(?:n(?:a(?:t(?:i(?:o(?:n)?)?)?)?)?)?)?)?)?)?$/i.test(v) && nonRedir[k + 1]) {
              addName(nonRedir[++k].value);
              sawDest = true;
              continue;
            }
            const dm = /^-d(?:e(?:s(?:t(?:i(?:n(?:a(?:t(?:i(?:o(?:n)?)?)?)?)?)?)?)?)?)?:(.+)$/i.exec(v);
            if (dm) { addName(dm[1]); sawDest = true; continue; }
          }
          if (!sawDest) {
            const pos = nonRedir.slice(cmdIdx + 1).filter(t => !t.value.startsWith('-') && !isUrl(t.value));
            if (pos.length) addName(pos[pos.length - 1].value);
          }
        } else if (cmd === 'aria2c' || isHttpDownload) {
          let gotOut = false;
          for (let k = cmdIdx + 1; k < nonRedir.length; k++) {
            const v = nonRedir[k].value;
            if ((v === '-o' || v === '--out' || v === '--output') && nonRedir[k + 1]) { addName(nonRedir[++k].value); gotOut = true; continue; }
            if (/^--(?:out|output)=/.test(v)) { addName(v.slice(v.indexOf('=') + 1)); gotOut = true; continue; }
          }
          if (!gotOut) {
            for (const t of nonRedir.slice(cmdIdx + 1)) {
              if (isUrl(t.value)) {
                const seg = t.value.split(/[?#]/)[0].split('/').pop();
                if (seg) addName(seg);
              }
            }
          }
        } else if (cmd === 'bitsadmin' || cmd === 'certutil') {
          const isDlMode = cmd === 'bitsadmin'
            ? cmdArgs.some(t => /^[-/]transfer$/i.test(t.value))
            : cmdArgs.some(t => /^[-/]urlcache$/i.test(t.value));
          if (isDlMode) {
            const pos = cmdArgs.filter(t => !t.value.startsWith('-') && !t.value.startsWith('/') && !isUrl(t.value));
            if (pos.length) addName(pos[pos.length - 1].value);
          }
        }
      }

      // 5) L7：bash -c / sh -c / cmd /c / powershell -c 内部的下载同样计入外层下载文件集合（仅含下载关键词时展开，防重复壳名退化）
      if (nestedDepth < 2 && nestedCalls < 16 && HAS_DL_KEYWORD_RE.test(evRaw)) {
        const nested = extractNestedShellCommands(nonRedir, evRaw);
        for (const item of nested) {
          if (!HAS_DL_KEYWORD_RE.test(item.cmd)) continue;
          if (++nestedCalls > 16) break;
          const innerParsed = tokenizeShell(item.cmd, { isWin, cmdMode: item.cmdMode });
          const innerWhy = processEvents(innerParsed.events, item.cmd, nestedDepth + 1);
          if (innerWhy) return innerWhy;
        }
      }

      pipeHasDownload = ev.pipedOut ? nextPipeHasDownload : false;
    }
    return '';
  };

  return processEvents(events, raw, 0);
}

function skipWrapperFlags(name, toks, startI) {
  let i = startI;
  if (name === 'start') {
    while (i < toks.length) {
      const v = toks[i].value;
      if (/^\/[a-z]/i.test(v)) {
        i++;
        if (/^\/d$/i.test(v)) i++;
        continue;
      }
      if (toks[i].raw === '""' || toks[i].raw === "''") { i++; continue; }
      break;
    }
    return i;
  }
  if (name === 'flock') {
    while (i < toks.length && toks[i].value.startsWith('-')) {
      const v = toks[i].value;
      i++;
      if (/^(?:-w|--timeout|-E|--conflict-exit-code)$/.test(v)) i++;
    }
    if (i < toks.length) i++; // 锁文件参数
    return i;
  }
  if (name === 'chroot') {
    while (i < toks.length && toks[i].value.startsWith('-')) i++;
    if (i < toks.length) i++; // 新根目录参数
    return i;
  }
  while (i < toks.length) {
    const v = toks[i].value;
    if (v === '--') { i++; break; }
    if (name === 'env' && /^[A-Za-z_]\w*=/.test(toks[i].raw)) { i++; continue; }
    if (name === 'timeout' && /^\d+(?:\.\d+)?[smhd]?$/i.test(v)) { i++; break; }
    if (!v.startsWith('-')) break;
    i++;
    if ((name === 'env' && /^(?:-[uCS]|--unset|--chdir|--split-string)$/.test(v)) ||
        (name === 'xargs' && /^(?:-[nPILdsaER]|--max-args|--max-procs|--replace|--max-lines|--delimiter|--max-chars|--arg-file|--eof)$/.test(v)) ||
        (name === 'sudo' && /^(?:-[ugCDprt]|--user|--group|--chdir)$/.test(v)) ||
        (name === 'nice' && (v === '-n' || v === '--adjustment')) ||
        (name === 'timeout' && /^(?:-[ks]|--kill-after|--signal)$/.test(v)) ||
        (name === 'stdbuf' && /^(?:-[ioe]|--input|--output|--error)$/.test(v)) ||
        (name === 'ionice' && /^(?:-[cnpPu]|--class|--classdata)$/.test(v)) ||
        (name === 'watch' && /^(?:-n|--interval)$/.test(v)) ||
        (name === 'strace' && /^-[oepsu]$/.test(v)) ||
        (name === 'wsl' && /^(?:-[du]|--distribution|--user|--cd)$/.test(v))) i++;
  }
  return i;
}

// 跳过前导赋值、shell 控制关键字与包装器（env/sudo/xargs/nohup/timeout/stdbuf/ionice/start/call 等），定位真正执行的命令词位置。
function unwrapCommandIdx(toks, startIdx = 0) {
  let i = startIdx;
  for (let hops = 0; hops < 8 && i < toks.length; hops++) {
    while (i < toks.length && (/^[A-Za-z_]\w*=/.test(toks[i].raw) || PS_ENV_ASSIGN_RE.test(toks[i].raw) || toks[i].raw === '!' || toks[i].raw === '&' || toks[i].raw === '.' || SHELL_KEYWORDS.has(toks[i].raw))) i++;
    if (i >= toks.length) break;
    const name = normCmdName(toks[i].raw);
    if (!WRAPPER_CMDS.has(name)) return i;
    i = skipWrapperFlags(name, toks, i + 1);
  }
  return i;
}

// 检查每段开头命令词，以及 sudo/env/xargs/timeout/stdbuf 等包装器后面的命令词是否藏了变量、命令替换或转义。
function checkHiddenCommandWords(events, { fromQuotedArg = false } = {}) {
  let varReason = '';
  for (const ev of events) {
    if (ev.type !== 'cmd') continue;
    const toks = ev.tokens.filter(t => !t.isRedirTarget);
    let i = 0;
    for (let hops = 0; hops < 8 && i < toks.length; hops++) {
      while (i < toks.length && (/^[A-Za-z_]\w*=/.test(toks[i].raw) || PS_ENV_ASSIGN_RE.test(toks[i].raw) || toks[i].raw === '!' || toks[i].raw === '&' || toks[i].raw === '.' || SHELL_KEYWORDS.has(toks[i].raw))) i++;
      if (i >= toks.length) break;
      const tok = toks[i];
      if (HIDDEN_CMD_WORD.test(tok.raw)) {
        if (!fromQuotedArg || /\\x/i.test(tok.raw)) return HIDDEN;
        if (!varReason) varReason = VAR_PARTIAL;
        break;
      }
      const name = normCmdName(tok.raw);
      if (WRAPPER_CMDS.has(name)) {
        i = skipWrapperFlags(name, toks, i + 1);
        continue;
      }
      break;
    }
  }
  return varReason;
}

function parseCdTarget(toks) {
  const args = [];
  let flags = true;
  for (let i = 1; i < toks.length; i++) {
    const t = toks[i];
    const v = t.value;
    if (flags && v === '--') { flags = false; continue; }
    if (flags && (/^-[LPe@]+$/.test(v) || /^\/d$/i.test(v))) continue;
    if (flags && /^-(?:path|literalpath)$/i.test(v)) { flags = false; continue; }
    if (flags && /^-(?:path|literalpath):(.+)$/i.test(v)) {
      const wv = t.winValue || v;
      args.push({ raw: t.raw, value: v.slice(v.indexOf(':') + 1), winValue: wv.slice(wv.indexOf(':') + 1) });
      continue;
    }
    if (flags && v.startsWith('-')) return null; // 例如 cd - 或不认识的开关
    args.push(t);
  }
  if (args.length !== 1) return null;
  const target = args[0];
  const cand = target.winValue || target.value;
  if (!cand || cand === '-' || isUrl(cand) || isUncOrDevicePath(cand) || /^~/.test(cand) || /[$`%*?[\]{}()<>]/.test(target.raw)) return null;
  return cand;
}

// 原则 3：有界花括号展开（如 cat {a.txt,//host/share/x}、cat ../{a,conf}/settings.json）。
// 跳过 ${VAR} 与不含逗号的 {single}；线性栈配对 + 限制单词内 { 数量与展开项数，避免病态输入耗时超限。
function expandBraceArg(str, maxItems = MAX_BRACE_EXPAND, cache = null) {
  if (cache && cache.has(str)) return cache.get(str);
  let openCount = 0;
  for (let i = 0; i < str.length; i++) {
    if (str[i] === '{' && (i === 0 || str[i - 1] !== '$')) {
      if (++openCount > MAX_BRACE_OPENS) {
        const res = { items: [str], overflow: true, expanded: false };
        if (cache) cache.set(str, res);
        return res;
      }
    }
  }
  let queue = [str];
  let expanded = false;
  for (let round = 0; round < 8; round++) {
    let anyChanged = false;
    const next = [];
    for (const s of queue) {
      // 单趟线性栈找最内层非 ${...} 且包含逗号的配对 {...}
      const stack = [];
      let open = -1, close = -1;
      for (let i = 0; i < s.length; i++) {
        const ch = s[i];
        if (ch === '{') {
          stack.push({ pos: i, hasComma: false, isDollar: i > 0 && s[i - 1] === '$' });
        } else if (ch === ',') {
          if (stack.length) stack[stack.length - 1].hasComma = true;
        } else if (ch === '}') {
          if (stack.length) {
            const top = stack.pop();
            if (!top.isDollar && top.hasComma) { open = top.pos; close = i; break; }
          }
        }
      }
      if (open < 0) {
        next.push(s);
        continue;
      }
      anyChanged = true;
      expanded = true;
      const prefix = s.slice(0, open);
      const suffix = s.slice(close + 1);
      const alts = s.slice(open + 1, close).split(',');
      for (const alt of alts) {
        next.push(prefix + alt + suffix);
        if (next.length > maxItems) {
          const res = { items: next, overflow: true, expanded };
          if (cache) cache.set(str, res);
          return res;
        }
      }
    }
    queue = next;
    if (!anyChanged) {
      const res = { items: queue, overflow: false, expanded };
      if (cache) cache.set(str, res);
      return res;
    }
  }
  const res = { items: queue, overflow: true, expanded };
  if (cache) cache.set(str, res);
  return res;
}

// 从单个已拆分的子串提取路径候选（支持 @ / < / 短开关 -X 与 /X / 多层等号 / 括号与前导符号 / 冒号 / curl 名@文件）。
function extractCandidatesFromStr(rawVal, isPkg, push, { isLocalFilePos = false, isCurlAtFile = false, noEqRecurse = false } = {}, depth = 0) {
  if (!rawVal || depth > 3) return;

  // L3：提取 PowerShell ${G:\work\...} 等花括号变量里的路径，避免靠 ${...} 绕过路径核对。
  if (depth < 2 && rawVal.includes('${')) {
    for (const m of rawVal.matchAll(/\$\{([^}\r\n]+)\}/g)) {
      const inner = m[1].trim();
      if (inner && inner !== rawVal) {
        extractCandidatesFromStr(inner, isPkg, push, { isLocalFilePos, isCurlAtFile, noEqRecurse }, depth + 1);
      }
    }
  }

  // 即使整词或短开关带 协议://（如 curl -F "https://a=@.env"、-Fhttps://a=@.env），也要先提取 =@ / =<。
  if (rawVal.includes('=@') || rawVal.includes('=<')) {
    for (const m of rawVal.matchAll(/=([@<])([^;]+)/g)) {
      const target = m[2].trim();
      if (target) push(target, false);
    }
  }
  // curl --data-urlencode 名@文件 / --variable 名@文件
  if (isCurlAtFile && rawVal.includes('@')) {
    const atIdx = rawVal.indexOf('@');
    const afterAt = rawVal.slice(atIdx + 1).trim();
    if (afterAt) push(afterAt, false);
  }

  // 剥除包裹整段的括号与前导标点（[../conf/settings.json]、(../conf/x)、!../conf/x、#../conf/x、%../conf/x、?../conf/x）
  if (depth < 2) {
    let unwrapped = rawVal;
    if ((unwrapped.startsWith('[') && unwrapped.endsWith(']')) ||
        (unwrapped.startsWith('(') && unwrapped.endsWith(')')) ||
        (unwrapped.startsWith('{') && unwrapped.endsWith('}'))) {
      unwrapped = unwrapped.slice(1, -1).trim();
    } else if (/^[[\](){}!#?%]/.test(unwrapped) || /[[\](){}]+$/.test(unwrapped)) {
      // 保留中间的字符类 [c]onf 与 extglob @(conf)，只剥去外侧成对或边缘多余的孤立括号与前导符号。
      const leadTrim = unwrapped.replace(/^[!#?%]+/, '');
      if (leadTrim !== unwrapped && leadTrim) {
        extractCandidatesFromStr(leadTrim, isPkg, push, { isLocalFilePos, isCurlAtFile, noEqRecurse }, depth + 1);
      }
      const edgeTrim = unwrapped.replace(/^[({]+/, '').replace(/[)}]+$/, '');
      if (edgeTrim !== unwrapped && edgeTrim) {
        extractCandidatesFromStr(edgeTrim, isPkg, push, { isLocalFilePos, isCurlAtFile, noEqRecurse }, depth + 1);
      }
      unwrapped = rawVal;
    }
    if (unwrapped && unwrapped !== rawVal) {
      extractCandidatesFromStr(unwrapped, isPkg, push, { isLocalFilePos, isCurlAtFile, noEqRecurse }, depth + 1);
    }
  }

  if (isUrl(rawVal) || /^file:/i.test(rawVal)) {
    if (isRemoteUrlScheme(rawVal) || /^file:/i.test(rawVal) || !isKnownRemoteUrl(rawVal) || hasDotDotSeg(rawVal) || isLocalFilePos) {
      push(rawVal, false);
    }
    return;
  }
  if (isUncOrDevicePath(rawVal) || TRIPLE_SLASH_UNC_RE.test(rawVal) || NT_OBJ_PREFIX_RE.test(rawVal)) {
    push(rawVal, false);
    return;
  }

  // 路径中夹带 ?x://、#http:// 或尾部 ://（如 ../conf/settings.json?x://、/work/conf/settings.json://x）
  const schemeIdx = rawVal.indexOf('://');
  if (schemeIdx > 0 && !rawVal.startsWith('-') && !rawVal.includes('=')) {
    const beforeScheme = rawVal.slice(0, schemeIdx).split(/[?#]/)[0];
    if (beforeScheme && (beforeScheme.includes('/') || beforeScheme.includes('\\') || beforeScheme.startsWith('.'))) {
      push(beforeScheme, false);
    }
  }

  const psColon = /^[-/](?:[a-z][\w-]*):(.+)$/i.exec(rawVal);
  const psVal = psColon ? psColon[1] : '';
  const psIsKnownUrl = Boolean(psVal && isKnownRemoteUrl(psVal) && !hasDotDotSeg(psVal) && !isLocalFilePos);
  const shortFlagUrl = /^-[a-zA-Z](?:https?|ftps?|sftp|socks[45][ah]?|ws|wss|file|ssh|rsync|smb|cifs):\/\//i.test(rawVal);

  if (shortFlagUrl) {
    const restUrl = rawVal.slice(2);
    if (isRemoteUrlScheme(restUrl) || /^file:/i.test(restUrl) || !isKnownRemoteUrl(restUrl) || hasDotDotSeg(restUrl) || isLocalFilePos) {
      push(restUrl, false);
    }
    return;
  }
  if (psColon && psVal && !psIsKnownUrl) {
    extractCandidatesFromStr(psVal, isPkg, push, { isLocalFilePos, isCurlAtFile }, depth + 1);
  }
  if (psIsKnownUrl) return;

  // 多层等号全拆（如 tool --a=b=../conf/settings.json、--post-file=.env、-F f=@.aws/config）；
  // 等号超过 8 个时改为按段去重拆分并禁用递归等号展开，避免 =@ ×1300 或 a= ×1998 退化成超线性耗时。
  if (!noEqRecurse && rawVal.includes('=')) {
    const eqParts = rawVal.split('=');
    if (eqParts.length <= 9) {
      let eqPos = rawVal.indexOf('=');
      let firstEqWasKnownUrl = false;
      let first = true;
      while (eqPos > 0 && eqPos < rawVal.length - 1) {
        const rhs = rawVal.slice(eqPos + 1);
        if (isKnownRemoteUrl(rhs) && !hasDotDotSeg(rhs) && !isLocalFilePos && !rhs.includes('=@') && !rhs.includes('=<') && !rhs.includes(':..')) {
          if (first) firstEqWasKnownUrl = true;
          break;
        }
        first = false;
        const val = rhs.startsWith('@') || rhs.startsWith('<') ? rhs.slice(1) : rhs;
        if (val) {
          push(val, false);
          if (val !== rhs || val.includes(':') || /^[[\](){}!#?%]/.test(val)) {
            extractCandidatesFromStr(val, isPkg, push, { isLocalFilePos, isCurlAtFile, noEqRecurse: true }, depth + 1);
          }
        }
        eqPos = rawVal.indexOf('=', eqPos + 1);
      }
      if (firstEqWasKnownUrl) return;
    } else {
      const seenEqPart = new Set();
      for (let k = 1; k < eqParts.length; k++) {
        const part = eqParts[k].trim();
        if (!part || seenEqPart.has(part)) continue;
        seenEqPart.add(part);
        const val = part.startsWith('@') || part.startsWith('<') ? part.slice(1) : part;
        if (val) {
          push(val, false);
          if (val !== part || val.includes(':') || /^[[\](){}!#?%]/.test(val)) {
            extractCandidatesFromStr(val, isPkg, push, { isLocalFilePos, isCurlAtFile, noEqRecurse: true }, depth + 1);
          }
        }
      }
    }
  }

  // 处理完整值（含带空格的引号路径），含普通已知远程网址且不含 .. 且不是路径开头的整串不当本地路径
  const hasKnownUrl = hasUrl(rawVal) && /(?:https?|ftps?|wss?|ssh|sftp|git|rsync):\/\//i.test(rawVal);
  if ((!rawVal.startsWith('-') || rawVal.includes('/') || rawVal.includes('\\')) &&
      (!hasKnownUrl || hasDotDotSeg(rawVal) || isLocalFilePos || isLocalAbsPath(rawVal) || /^\.\.?[\\/]/.test(rawVal))) {
    push(rawVal, false);
  }

  // Git 版本冒号（HEAD:.env、:2:remote/agent.js）、Docker 卷映射（../conf:/x）与 PowerShell provider（FileSystem::\\host\share），
  // 跳过网址自身的协议与端口冒号，但保留网址后面紧跟的冒号段（如 x=http://a/b:../conf/settings.json）。
  if (!isWinDrivePath(rawVal) && rawVal.includes(':')) {
    const masked = hasUrl(rawVal)
      ? rawVal.replace(/(^|[\s=,;:'"(\[{])[a-z][a-z0-9+.-]+:\/\/[^:\s;,'")\]}\/]+(?::\d+)?(?:\/[^:\s;,'")\]}]*)?/gi, '$1')
      : rawVal;
    if (masked.includes(':')) {
      const colonParts = masked.split(':');
      const head = colonParts[0].trim();
      if (head && (head.includes('/') || head.includes('\\') || head === '..' || head.startsWith('.'))) {
        push(head, false);
      }
      for (let k = 1; k < colonParts.length; k++) {
        const part = colonParts[k].trim();
        if (part && (!isKnownRemoteUrl(part) || isRemoteUrlScheme(part) || /^file:/i.test(part) || hasDotDotSeg(part))) {
          push(part, false);
        }
      }
    }
  }

  // @path / <path（curl -d @.env、-d @.aws/config、-F f=<.env、-d @\\evil\share）
  if (rawVal.startsWith('@') || rawVal.startsWith('<')) {
    const body = rawVal.slice(1);
    if (body) push(body, isPkg && rawVal.startsWith('@'));
  }

  // 短开关紧贴路径（-T.npmrc、-d@.env、-Ff=@.env、-sT.npmrc、-i.env、-K.env、-Cremote、-T\\host\share、-Fhttps://a=@.env）
  if (/^-[a-zA-Z]/.test(rawVal) && rawVal.length > 2) {
    const rest = rawVal.slice(2);
    if (rest.startsWith('@') || rest.startsWith('<')) {
      const val = rest.slice(1);
      if (val) push(val, false);
    } else if (!isKnownRemoteUrl(rest) && !hasKnownUrl) {
      push(rest, false);
    } else if (isUrl(rest) && (isRemoteUrlScheme(rest) || /^file:/i.test(rest) || !isKnownRemoteUrl(rest) || hasDotDotSeg(rest))) {
      push(rest, false);
    }
    const clustered = /^-[a-zA-Z]+([./\\@<~].+)$/.exec(rawVal);
    if (clustered) {
      const tail = clustered[1];
      const val = tail.startsWith('@') || tail.startsWith('<') ? tail.slice(1) : tail;
      if (val && (!isKnownRemoteUrl(val) || isRemoteUrlScheme(val) || /^file:/i.test(val) || hasDotDotSeg(val))) {
        push(val, false);
      }
    }
  }

  // Windows / MSVC 风格开关紧贴路径（cl /I..\conf、/Fo..\conf\a.obj、/I\\host\share\inc、/IG:\work\conf）
  const slashFlag = /^\/[a-zA-Z]{1,3}([.\\@<~].+|\/\/.+|[a-zA-Z]:[\\/].+)$/.exec(rawVal);
  if (slashFlag) {
    const tail = slashFlag[1];
    const val = tail.startsWith('@') || tail.startsWith('<') ? tail.slice(1) : tail;
    if (val) push(val, false);
  }
}

// 原则 3：先按花括号、逗号、加号、分号、等号、括号全拆，再对每段各自判断网址外形与双层路径核对。
function extractPathCandidates(tok, cmd, { isWin = false, braceCache = null } = {}) {
  // M1：跳过 find -exec 结束符 ; / + 与单个被反斜杠转义的标点（如 \;、\+），避免把 \; 切出 \ 当根目录。
  if (tok.raw === '\\;' || tok.raw === '\\+' || (!tok.hasQuoteChar && (tok.value === ';' || tok.value === '+'))) {
    return { candidates: [], overflow: false };
  }
  const out = [];
  const seen = new Set();
  const fedStrs = new Set();
  const isPkg = PKG_CMDS.has(cmd);
  const isLocalFilePos = Boolean(tok.isLocalFilePos || tok.isRedirTarget);
  const isCurlAtFile = Boolean(tok.isCurlAtFile);
  let overflow = false;
  let curFromInnerStrip = false;
  const push = (val, skipProtectedName = false) => {
    if (!val) return;
    if (isKnownRemoteUrl(val) && !isRemoteUrlScheme(val) && !/^file:/i.test(val) && !hasDotDotSeg(val) && !isLocalFilePos) return;
    const key = (skipProtectedName ? '1\0' : '0\0') + val;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ val, skipProtectedName, fromInnerQuoteStrip: curFromInnerStrip });
  };
  const views = new Set();
  if (tok.winValue) views.add(tok.winValue);
  views.add(tok.value);
  if (!isWin && tok.hasPosixCharEscape && tok.posixValue && !isWinDrivePath(tok.value) && !WIN_ONLY_CMDS.has(cmd) && !views.has(tok.posixValue)) {
    views.add(tok.posixValue);
  }
  const isSingleEscPunct = /^\\[^\w\\/\s]$/.test(tok.raw);
  const stripped = isSingleEscPunct ? '' : tok.raw.replace(/['"\x60^]/g, '');
  const strippedIsNew = Boolean(stripped && !views.has(stripped));
  if (strippedIsNew) views.add(stripped);

  const allowBrace = !tok.quotedOnly || Boolean(tok.allowQuotedBrace);
  const feedPiece = piece => {
    const trimmed = piece.trim();
    if (!trimmed || fedStrs.has(trimmed)) return;
    fedStrs.add(trimmed);
    extractCandidatesFromStr(trimmed, isPkg, push, { isLocalFilePos, isCurlAtFile });
  };
  const feed = s => {
    if (!s) return;
    feedPiece(s);
    // 先按 , + ; | 拆开，再由每段各自判断是否网址（解决 type http://a,.env、copy x://a+..\conf\x、java -cp "a;../conf"）
    if (/[,+;|]/.test(s)) {
      for (const part of s.split(/[,+;|]/)) {
        if (part && part !== s) feedPiece(part);
      }
    }
  };

  for (const v of views) {
    curFromInnerStrip = Boolean(strippedIsNew && tok.quotedOnly && v === stripped);
    if (allowBrace && v.includes('{') && v.includes(',') && v.includes('}')) {
      const exp = expandBraceArg(v, MAX_BRACE_EXPAND, braceCache);
      if (exp.overflow) {
        overflow = true;
        // 溢出时仍把逗号拆开的原始片段（剥掉外层 {}）过一遍，保证藏在里面的受保护路径报明确原因。
        feed(v);
        for (const piece of v.split(',')) {
          const clean = piece.replace(/^[{}]+|[{}]+$/g, '').trim();
          if (clean) feedPiece(clean);
        }
      } else {
        for (const item of exp.items) feed(item);
        if (!exp.expanded) feed(v);
      }
    } else {
      feed(v);
    }
  }
  return { candidates: out, overflow };
}

// 原则 2：扫描命令里的 $(...)、反引号、`<(…)`、`>(…)` 嵌套命令。
function extractSubstitutions(str) {
  const subs = [];
  let quote = '';
  let i = 0;
  const n = str.length;
  while (i < n) {
    const ch = str[i];
    if (quote === "'") {
      if (ch === "'") quote = '';
      i++;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < n) { i += 2; continue; }
      if (ch === '"') { quote = ''; i++; continue; }
      if (ch === '$' && str[i + 1] === '(') {
        const close = scanBalancedParen(str, i + 2);
        if (close < 0) return { subs, unclosed: true };
        const inner = str.slice(i + 2, close).trim();
        if (inner) subs.push(inner);
        i = close + 1;
        continue;
      }
      if (ch === '`') {
        let j = i + 1;
        while (j < n) {
          if (str[j] === '\\' && str[j + 1] === '`') { j += 2; continue; }
          if (str[j] === '`') break;
          j++;
        }
        if (j < n) {
          const inner = str.slice(i + 1, j).replace(/\\`/g, '`').trim();
          if (inner && /[A-Za-z0-9_./~-]/.test(inner)) subs.push(inner);
          i = j + 1;
          continue;
        }
      }
      i++;
      continue;
    }
    if (ch === '\\' && i + 1 < n && /['"\\]/.test(str[i + 1])) { i += 2; continue; }
    if (ch === "'" || ch === '"') { quote = ch; i++; continue; }
    if ((ch === '$' || ch === '<' || ch === '>' || ch === '@') && str[i + 1] === '(') {
      const close = scanBalancedParen(str, i + 2);
      if (close < 0) return { subs, unclosed: true };
      const inner = str.slice(i + 2, close).trim();
      if (inner) subs.push(inner);
      i = close + 1;
      continue;
    }
    if (ch === '`') {
      let j = i + 1;
      while (j < n) {
        if (str[j] === '\\' && str[j + 1] === '`') { j += 2; continue; }
        if (str[j] === '`') break;
        j++;
      }
      if (j < n) {
        const inner = str.slice(i + 1, j).replace(/\\`/g, '`').trim();
        // 排除 PowerShell 的 `\`\ 反引号转义（中间只有单个反斜杠，不含命令字符）。
        if (inner && /[A-Za-z0-9_./~-]/.test(inner)) subs.push(inner);
        i = j + 1;
        continue;
      }
    }
    i++;
  }
  return { subs, unclosed: false };
}

// 必修四整条命令文字级 UNC 兜底：在去引号、去 ^、去 \/ 转义后的掩码文本上，
// 找「分隔符后两个以上斜杠 + 主机 + 斜杠」，前面紧跟 协议: 的不算。
const UNC_FALLBACK_RE = new RegExp(
  `(?:^|[\\s;|&(<>,'"+{=:\\[!#%])([\\\\/]{2,})(${UNC_HOST_SRC})[\\\\/]`,
  'gu',
);
const SHORT_FLAG_SCHEME_RE = /(?:^|[\s;|&(<>,'"+{=])-[a-zA-Z](?:https?|ftps?|sftp|socks[45][ah]?|ws|wss|ssh|rsync)$/i;
function checkUncTextFallback(uncMaskedRaw) {
  const flat = uncMaskedRaw.replace(/['"\x60^]/g, '').replace(/\\\//g, '/');
  UNC_FALLBACK_RE.lastIndex = 0;
  let m;
  while ((m = UNC_FALLBACK_RE.exec(flat))) {
    const slashPos = m.index + m[0].indexOf(m[1]);
    if (slashPos > 0 && flat[slashPos - 1] === ':' && !m[1].includes('\\')) {
      const beforeColon = flat.slice(0, slashPos - 1);
      // 跳过正常网址协议（https://、--url=https://、{"url":"https://..."}、-xhttp://...）与单字母盘符 G://，
      // 但不放过双冒号 PowerShell provider（FileSystem:://...）、-Path://...、file:// / smb://。
      if (beforeColon.endsWith(':')) return REMOTE;
      if (SHORT_FLAG_SCHEME_RE.test(beforeColon)) continue;
      const schemeM = /(?:^|[\s;|&(<>,'"+{=:\[\(])([a-z][a-z0-9+.-]*)$/i.exec(beforeColon);
      if (schemeM) {
        const scheme = schemeM[1].toLowerCase();
        if (scheme === 'smb' || scheme === 'cifs') return REMOTE;
        if (scheme === 'file') {
          const rest = flat.slice(slashPos + m[1].length);
          if (parseFileUrl('file://' + rest)?.remote) return REMOTE;
        }
        continue;
      }
    }
    return REMOTE;
  }
  return '';
}

// 原则 2：从命令段任意位置提取内嵌壳命令（bash/sh -c 含 --rcfile/-c -x/-c --/+x、cmd /c /k /r /d/c 含 cmd 单引号规则、
// powershell/pwsh 含缩写开关、eval/iex）。与「未豁免带空白引号词一律递归」形成双保险。
function extractNestedShellCommands(toks, raw) {
  const out = [];
  const stripOuterQuotes = s => {
    const t = s.trim();
    if (t.length >= 2 && ((t[0] === '"' && t.at(-1) === '"') || (t[0] === "'" && t.at(-1) === "'"))) {
      return t.slice(1, -1);
    }
    return t;
  };
  for (let idx = 0; idx < toks.length; idx++) {
    if (toks[idx].skipPathCheck) continue;
    const name = normCmdName(toks[idx].raw);
    if (SHELL_C_CMDS.has(name)) {
      let sawC = false;
      for (let j = idx + 1; j < toks.length; j++) {
        const v = toks[j].value;
        if (v === '--') {
          if (sawC && toks[j + 1]) {
            out.push({ cmd: toks[j + 1].winValue || toks[j + 1].value, shell: 'posix' });
          }
          break;
        }
        if (/^(?:[-+][a-z]*[oO]|--rcfile|--init-file)$/i.test(v)) { j++; continue; }
        if (/^-[a-z]*c[a-z]*$/i.test(v)) {
          sawC = true;
          continue;
        }
        if (v.startsWith('-') || v.startsWith('+')) continue;
        if (sawC) out.push({ cmd: toks[j].winValue || toks[j].value, shell: 'posix' });
        break;
      }
    } else if (name === 'cmd') {
      for (let j = idx + 1; j < toks.length; j++) {
        const v = toks[j].value;
        const wv = toks[j].winValue || v;
        const cm = /^(?:\/[a-z](?::[^\s/]*)?)*\/([ckr])(.*)$/i.exec(v);
        if (!cm) continue;
        const rest = toks.slice(j + 1);
        if (!cm[2]) {
          if (!rest.length) break;
          const tail = raw ? raw.slice(rest[0].start, rest[rest.length - 1].end) : rest.map(t => t.raw).join(' ');
          out.push({ cmd: stripOuterQuotes(tail), cmdMode: true });
        } else {
          let tail;
          const rawCm = raw && /^(?:\/[a-z](?::[^\s/]*)?)*\/[ckr]/i.exec(toks[j].raw);
          if (rawCm) {
            const endPos = rest.length ? rest[rest.length - 1].end : toks[j].end;
            tail = raw.slice(toks[j].start + rawCm[0].length, endPos);
          } else {
            const wCm = /^(?:\/[a-z](?::[^\s/]*)?)*\/[ckr](.*)$/i.exec(wv);
            tail = [wCm ? wCm[1] : cm[2], ...rest.map(t => t.raw)].join(' ');
          }
          out.push({ cmd: stripOuterQuotes(tail), cmdMode: true });
        }
        break;
      }
    } else if (name === 'powershell' || name === 'pwsh') {
      const psValFlags = /^[-/](?:ep|ex[a-z]*|i|if|in[a-z]*|o|of|ou[a-z]*|w|wi[a-z]*|config[a-z]*|wd|wo[a-z]*|settingsfile|custompipename|v|ver[a-z]*|psconsolefile|culture|uiculture)$/i;
      for (let j = idx + 1; j < toks.length; j++) {
        const v = toks[j].value;
        const wv = toks[j].winValue || v;
        if (/^[-/](?:f|fi|fil|file)(?::.*)?$/i.test(v)) break;
        if (/^[-/](?:c|co|com|comm|comma|comman|command)$/i.test(v)) {
          const joined = toks.slice(j + 1).map(t => t.winValue || t.value).join(' ');
          if (joined) out.push({ cmd: joined, shell: 'powershell' });
          break;
        }
        if (/^[-/](?:c|co|com|comm|comma|comman|command):(.+)$/i.test(v)) {
          out.push({ cmd: [wv.slice(wv.indexOf(':') + 1), ...toks.slice(j + 1).map(t => t.winValue || t.value)].join(' '), shell: 'powershell' });
          break;
        }
        if (psValFlags.test(v)) { j++; continue; }
        if (v.startsWith('-') || v.startsWith('/')) continue;
        out.push({ cmd: toks.slice(j).map(t => t.winValue || t.value).join(' '), shell: 'powershell' });
        break;
      }
    } else if (name === 'eval' || name === 'iex' || name === 'invoke-expression') {
      const rest = toks.slice(idx + 1).map(t => t.winValue || t.value).join(' ').trim();
      if (rest) out.push({ cmd: rest, cmdMode: false });
    }
  }
  return out;
}

function* deleteParts(raw) {
  // 分号可能在带引号的路径里，-Recurse 又可能在路径之后。不能在两者之间截断。
  let start = 0, quote = '';
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (/[\\\x60^]/.test(c) && /[;&|'"\\]/.test(raw[i + 1])) { i++; continue; }
    if (quote) { if (c === quote) quote = ''; continue; }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (c === '&' && raw[i - 1] === '>' && /[12]/.test(raw[i + 1])) continue;
    if (/[;&|\r\n]/.test(c)) { yield raw.slice(start, i); start = i + 1; }
  }
  yield raw.slice(start);
}

function isRecursiveDeleteText(text) {
  for (const m of text.matchAll(DELETE_TOOL_RE)) {
    const tool = m[1].toLowerCase();
    const rest = text.slice(m.index + m[0].length);
    if (RECURSIVE.test(rest)) return true;
    if ((tool === 'del' || tool === 'erase' || tool === 'rd' || tool === 'rmdir') && CMD_RECURSIVE.test(rest)) return true;
  }
  return false;
}

function checkDeletes(raw, checkDir) {
  // 只对递归删除解析目标。保留大小写和引号内的空格，开关、目标和执行位置有歧义就回电脑。
  let moved = false;
  for (const part of deleteParts(raw)) {
    const plain = part.replace(/['"\x60^]/g, '').replace(/\\/g, '/');
    const escaped = part.replace(/['"\x60^\\]/g, '');
    const spaced = part.replace(/['"]/g, ' ').replace(/[\x60^]/g, '').replace(/\\/g, '/');
    // 递归删除前切换了目录或移动/新建了目录与链接时，预先核对的目录集合已失效。
    if (/\b(?:cd|chdir|pushd|popd|set-location|sl|push-location|pop-location|mv|move|move-item|mi|ren|rename|rename-item|rni|ln|mklink|new-item|ni)\b/i.test(escaped)) moved = true;
    if (!isRecursiveDeleteText(plain) && !isRecursiveDeleteText(escaped) && !isRecursiveDeleteText(spaced)) continue;
    // 只剥掉末尾明确的输出重定向，后面再跟目标或还有无法解释的符号就不放行。
    const operands = part.replace(/(?:(?:\s+[12]?)?>{1,2}\s*[\w./-]+|\s+[12]>&[12])+\s*$/, '');
    if (moved || !checkDir || /[\x60^$%*?[\]{}()~!,<>]|\\\s/.test(operands)) return WIDE_DELETE;
    const pieces = operands.match(/\s+|(?:[^\s"']+|"[^"]*"|'[^']*')+/g) || [];
    if (pieces.join('') !== operands) return WIDE_DELETE;
    const tokens = pieces.filter(piece => piece.trim());
    const name = (tokens.shift() || '').replace(/['"]/g, '');
    if (!/^(?:remove-item|ri|rm|del|erase|rd|rmdir)(?:\.exe)?$/i.test(name)) return WIDE_DELETE;
    let count = 0, flags = true;
    for (let i = 0; i < tokens.length; i++) {
      const target = tokens[i].replace(/['"]/g, '');
      if (flags && target === '--') { flags = false; continue; }
      if (flags && /^(?:remove-item|ri)$/i.test(name) && /^-(?:erroraction|ea)$/i.test(target)) {
        if (!/^(?:stop|continue|silentlycontinue|ignore|inquire|suspend|break)$/i.test(tokens[++i]?.replace(/['"]/g, ''))) return WIDE_DELETE;
        continue;
      }
      if (flags && (/^(?:-[dfiprvwx]+|--recursive|--force|-force|-path|-literalpath)$/i.test(target) ||
          target.length >= 2 && '-recurse'.startsWith(target.toLowerCase()))) continue;
      if (flags && /^(?:del|erase|rd|rmdir)$/i.test(name) && /^(?:\/[qs])+$/i.test(target)) continue;
      if (!target || target.startsWith('-')) return WIDE_DELETE;
      if (isUncOrDevicePath(target)) return REMOTE;
      let ok = false;
      try { ok = Boolean(checkDir(target)); } catch { return WIDE_DELETE; }
      if (!ok) return WIDE_DELETE;
      count++;
    }
    if (!count) return WIDE_DELETE;
  }
  return '';
}

// M4：在 for 循环内把由循环变量构成的简单引用（$var / ${var}）展开为 in 后面写明的具体词/通配列表。
function resolveForBoundValues(tok, forStack) {
  if (!forStack.length || !tok || !tok.hasVarExpand) return null;
  if (tok.hasPctVar || tok.hasAnsiCQuote || tok.hasBacktick || tok.hasTildeUser || HAS_SUBST_RAW_RE.test(tok.raw)) return null;
  const lookup = name => {
    for (let i = forStack.length - 1; i >= 0; i--) {
      if (forStack[i].varName === name) return forStack[i].values;
    }
    return null;
  };
  const s = tok.raw;
  const parts = [];
  let lit = '';
  let quote = '';
  let sawVar = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote === "'") {
      if (ch === "'") quote = '';
      else lit += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < s.length && /[$`"\\]/.test(s[i + 1])) { lit += s[++i]; continue; }
      if (ch === '"') { quote = ''; continue; }
      if (ch === '$') {
        const m = /^\$(?:([A-Za-z_]\w*)|\{([A-Za-z_]\w*)\})/.exec(s.slice(i));
        if (!m) return null;
        const vals = lookup(m[1] || m[2]);
        if (!vals || !vals.length) return null;
        if (lit) { parts.push([lit]); lit = ''; }
        parts.push(vals);
        sawVar = true;
        i += m[0].length - 1;
        continue;
      }
      lit += ch;
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === '\\' && i + 1 < s.length) { lit += s[++i]; continue; }
    if (ch === '$') {
      const m = /^\$(?:([A-Za-z_]\w*)|\{([A-Za-z_]\w*)\})/.exec(s.slice(i));
      if (!m) return null;
      const vals = lookup(m[1] || m[2]);
      if (!vals || !vals.length) return null;
      if (lit) { parts.push([lit]); lit = ''; }
      parts.push(vals);
      sawVar = true;
      i += m[0].length - 1;
      continue;
    }
    lit += ch;
  }
  if (!sawVar) return null;
  if (lit) parts.push([lit]);
  let expanded = [''];
  for (const opts of parts) {
    const next = [];
    for (const prefix of expanded) {
      for (const opt of opts) {
        next.push(prefix + opt);
        if (next.length > 32) return null;
      }
    }
    expanded = next;
  }
  return expanded;
}

// L9：判断递归读取类命令是否未指定扫描路径（此时默认扫描当前候选工作目录）。
const RG_SEP_LONG = new Set(['--context-separator', '--field-match-separator', '--field-context-separator', '--path-separator']);
function needsImplicitCwdScan(cmd, gitSub, nonRedir, cmdIdx, isPlainListCmd) {
  // 这几个默认就递归扫当前目录：第一个非开关参数是模式，第二个起才是路径
  if (cmd === 'rgrep' || cmd === 'fd' || cmd === 'fdfind' || cmd === 'ag' || cmd === 'ack' || cmd === 'ack-grep') {
    let plain = 0;
    for (let k = cmdIdx + 1; k < nonRedir.length; k++) {
      const v = nonRedir[k].value;
      if (v === '--') { plain += nonRedir.length - k - 1; break; }
      if (!v.startsWith('-') || v === '-') plain++;
    }
    return plain <= 1;
  }
  if (cmd === 'rg') {
    let sawPattern = false;
    let noPatternMode = false;
    let flagsEnded = false;
    for (let k = cmdIdx + 1; k < nonRedir.length; k++) {
      const v = nonRedir[k].value;
      if (!flagsEnded && v === '--') { flagsEnded = true; continue; }
      if (!flagsEnded && v.startsWith('-') && v.length > 1) {
        if (v === '--files' || v === '--type-list') { noPatternMode = true; continue; }
        if (v === '-e' || v === '--regexp' || v === '-f' || v === '--file') { sawPattern = true; k++; continue; }
        if (/^--(?:regexp|file)=/.test(v)) { sawPattern = true; continue; }
        if (v === '--ignore-file' || RG_SEP_LONG.has(v) || /^-(?:m|A|B|C|g|t|T|j|M|E|r|d)$/.test(v) || RG_VAL_LONG.has(v)) { k++; continue; }
        if (v === '--color' && nonRedir[k + 1] && /^(?:always|auto|never|ansi)$/i.test(nonRedir[k + 1].value)) { k++; continue; }
        continue;
      }
      if (noPatternMode || sawPattern) return false;
      sawPattern = true;
    }
    return true;
  }
  if (cmd === 'grep' || cmd === 'egrep' || cmd === 'fgrep') {
    let recursive = false;
    for (let k = cmdIdx + 1; k < nonRedir.length; k++) {
      const v = nonRedir[k].value;
      if (v === '--') break;
      if (/^(?:--(?:dereference-)?recursive|-[a-zA-Z]*[rR][a-zA-Z]*|--directories=recurse|-drecurse)$/.test(v)) { recursive = true; break; }
      if ((v === '-d' || v === '--directories') && nonRedir[k + 1]?.value === 'recurse') { recursive = true; break; }
    }
    if (!recursive) return false;
    let sawPattern = false;
    let flagsEnded = false;
    for (let k = cmdIdx + 1; k < nonRedir.length; k++) {
      const v = nonRedir[k].value;
      if (!flagsEnded && v === '--') { flagsEnded = true; continue; }
      if (!flagsEnded && v.startsWith('-') && v.length > 1) {
        if (v === '-e' || v === '--regexp' || v === '-f' || v === '--file') { sawPattern = true; k++; continue; }
        if (/^--(?:regexp|file)=/.test(v)) { sawPattern = true; continue; }
        if (v === '--exclude-from' || /^-(?:m|A|B|C|d|D)$/.test(v) || GREP_VAL_LONG.has(v)) { k++; continue; }
        continue;
      }
      if (sawPattern) return false;
      sawPattern = true;
    }
    return true;
  }
  if (cmd === 'git' && gitSub === 'grep') {
    const gIdx = nonRedir.findIndex((t, i) => i > cmdIdx && t.value.toLowerCase() === 'grep');
    if (gIdx < 0) return false;
    let sawPattern = false;
    let flagsEnded = false;
    for (let k = gIdx + 1; k < nonRedir.length; k++) {
      const v = nonRedir[k].value;
      if (!flagsEnded && v === '--') { return k + 1 >= nonRedir.length; }
      if (!flagsEnded && v.startsWith('-') && v.length > 1) {
        if (v === '-e' || v === '--regexp' || v === '-f') { sawPattern = true; k++; continue; }
        if (/^--regexp=/.test(v)) { sawPattern = true; continue; }
        if (/^-(?:m|A|B|C)$/.test(v) || GIT_GREP_VAL_LONG.has(v)) { k++; continue; }
        continue;
      }
      if (sawPattern) return false;
      sawPattern = true;
    }
    return true;
  }
  if (cmd === 'find') {
    for (let k = cmdIdx + 1; k < nonRedir.length; k++) {
      const v = nonRedir[k].value;
      if (/^-[HLP]$/.test(v) || /^-O/.test(v)) continue;
      if (v === '-D') { k++; continue; }
      if (v.startsWith('-') || v === '!' || v === '(' || v === ')') break;
      return false;
    }
    return true;
  }
  if (LIST_CMDS.has(cmd) && !isPlainListCmd) {
    for (let k = cmdIdx + 1; k < nonRedir.length; k++) {
      const v = nonRedir[k].value;
      if (v === '--') return k + 1 >= nonRedir.length;
      if (/^-(?:pa(?:th?)?|lit(?:eralpath?)?)(?::.+)?$/i.test(v)) return false;
      if (/^-(?:dep(?:th?)?|fil(?:ter?)?|inc(?:lude?)?|exc(?:lude?)?|attr(?:ibutes?)?|ea|erroraction|w|T|I)$/i.test(v) ||
          /^--(?:sort|time|format|color|block-size|tabsize|ignore|hide)$/.test(v)) {
        k++;
        continue;
      }
      if (v.startsWith('-') || (cmd === 'dir' && /^\/[a-z]/i.test(v))) continue;
      // 递归列目录时仅给当前目录里的裸通配（如 dir /s *.js、gci -r *.log）仍扫描当前目录。
      if (hasGlobChars(v) && !v.includes('/') && !v.includes('\\')) continue;
      return false;
    }
    return true;
  }
  if (cmd === 'tree') {
    for (let k = cmdIdx + 1; k < nonRedir.length; k++) {
      const v = nonRedir[k].value;
      if (v === '--') return k + 1 >= nonRedir.length;
      if (/^-(?:L|P|I|o|T|H)$/.test(v) || /^--(?:charset|filelimit|timefmt|sort|matchdirs)$/.test(v)) { k++; continue; }
      if (v.startsWith('-')) continue;
      return false;
    }
    return true;
  }
  if (cmd === 'du') {
    for (let k = cmdIdx + 1; k < nonRedir.length; k++) {
      const v = nonRedir[k].value;
      if (v === '--') return k + 1 >= nonRedir.length;
      if (/^-(?:d|B|t|X)$/.test(v) || /^--(?:max-depth|block-size|threshold|exclude|exclude-from|time-style|files0-from)$/.test(v)) { k++; continue; }
      if (v.startsWith('-')) continue;
      return false;
    }
    return true;
  }
  if (cmd === 'findstr') {
    let recursive = false;
    let sawPattern = false;
    for (let k = cmdIdx + 1; k < nonRedir.length; k++) {
      const v = nonRedir[k].value;
      if (v.startsWith('/') || v.startsWith('-')) {
        if (/^[-/][cg]:/i.test(v)) { sawPattern = true; continue; }
        if (/^[-/][dfa]:/i.test(v) || /^[-/]offline$/i.test(v)) continue;
        if (/^[-/][a-z]*s[a-z]*$/i.test(v)) recursive = true;
        continue;
      }
      if (!sawPattern) { sawPattern = true; continue; }
      if (hasGlobChars(v) && !v.includes('/') && !v.includes('\\')) continue;
      return false;
    }
    return recursive;
  }
  return false;
}

// Bash 的反引号可以开始命令替换，不能按 PowerShell 续行删掉。成对转义符也不能吃掉下一行。
const CONTINUATION = { posix: '\\', powershell: '`', cmd: '^' };
function joinShellLines(command, shell) {
  const escape = CONTINUATION[shell];
  return command.replace(/[\\`^]\r?\n/g, (part, at) => {
    if (part[0] !== escape) return part;
    let p = at;
    while (p > 0 && command[p - 1] === escape) p--;
    return (at - p) % 2 ? part : '';
  });
}

function phoneCommandBlock(command, checkDir, scope = {}, depth = 0) {
  try {
    if (depth > MAX_NEST_DEPTH) return PARTIAL;
    if (typeof command !== 'string' || !command.trim() || command.length > APPROVAL_COMMAND_MAX || INCOMPLETE.test(command)) return PARTIAL;
    const fsCtx = createFsCtx(scope);
    if (isTimeBudgetExceeded(fsCtx)) return PARTIAL;
    const inSubst = Boolean(scope._inSubst);
    const cmdMode = Boolean(scope._cmdMode);
    const fromQuotedArg = Boolean(scope._fromQuotedArg);
    const shell = cmdMode ? 'cmd' : scope.shell;
    // 通用执行卡没写壳名（包括 Windows 的 Git Bash）。只在有续行歧义时分别核对，共用预算。
    if (!shell && /[\\`^]\r?\n/.test(command)) {
      const views = new Set();
      for (const target of Object.keys(CONTINUATION)) {
        const view = joinShellLines(command, target);
        if (views.has(view)) continue;
        views.add(view);
        const why = phoneCommandBlock(command, checkDir, { ...scope, fsCtx, shell: target }, depth);
        if (why) return why;
      }
      return '';
    }
    // PowerShell 也把弯引号当引号、把几种长横线当开关前缀。递归删除检查和规则表用同一份归一结果。
    const raw = (shell ? joinShellLines(command, shell) : command)
      .replace(/[\u2018-\u201b]/g, "'").replace(/[\u201c-\u201f]/g, '"').replace(/[\u2013-\u2015]/g, '-');
    const parsed = tokenizeShell(raw, { isWin: fsCtx.isWin, cmdMode });
    if (parsed.unclosed) return PARTIAL;
    // 只看命令词法层的 function name、name () 和 alias。提交说明、heredoc 正文里的示例不算定义。
    const hasFunction = Boolean(scope._hasFunction) || raw.includes('<<') && parsed.events.some(ev =>
      ev.type === 'cmd' && ev.tokens.some((t, i) => /^(?:function|alias)$/i.test(t.raw) && i + 1 < ev.tokens.length ||
        t.raw.endsWith('(') && /^[ \t]*\)/.test(raw.slice(t.end))));
    const { maskedRaw, uncMaskedRaw } = markSafeLiterals(parsed.events, raw, { inSubst, hasFunction });
    const text = maskedRaw.replace(/['"\x60^]/g, '').toLowerCase();

    // 1) 规则表（零磁盘，线性 O(N) 匹配）：Windows 路径反斜线是分隔符，POSIX 中可能是转义，两种读法都查。
    for (const value of new Set([text.replace(/\\/g, '/'), text.replace(/\\/g, '')])) {
      const normalized = value.replace(/\.(?:exe|cmd|bat|com)(?=\s|[;&|()]|$)/g, '');
      for (const [, pattern, reason] of PHONE_PATH_RULES) if (pattern.test(value)) return reason;
      const ruleWhy = checkPhoneCommandRules(normalized);
      if (ruleWhy) return ruleWhy;
    }

    const dlExecWhy = checkDownloadAndExec(parsed.events, raw, { isWin: fsCtx.isWin });
    if (dlExecWhy) return dlExecWhy;

    const hiddenWhy = checkHiddenCommandWords(parsed.events, { fromQuotedArg });
    if (hiddenWhy && hiddenWhy !== VAR_PARTIAL) return hiddenWhy;

    if (parsed.ambiguousQuote) return PARTIAL;
    if (scope.cwd && isUncOrDevicePath(scope.cwd)) return REMOTE;

    const deleteWhy = checkDeletes(maskedRaw, checkDir);
    if (deleteWhy) return deleteWhy;

    const extraList = Array.isArray(scope.extra) ? scope.extra : [];
    const extraHasWinDrive = extraList.some(e => typeof e === 'string' && isWinDrivePath(e));
    const baseHasWinDrive = fsCtx.isWin || isWinDrivePath(fsCtx.appRoot) || extraHasWinDrive;
    const extraTextsByDir = new Map();
    const getExtraTexts = dir => {
      const key = dir || '';
      if (extraTextsByDir.has(key)) return extraTextsByDir.get(key);
      const list = [];
      const ancestorList = [];
      const ancestorFlags = [];
      for (const e of extraList) {
        if (typeof e !== 'string' || !e) continue;
        if (isUncOrDevicePath(e)) return { remote: true };
        const isAbsOrParent = isLocalAbsPath(e) || hasDotDotSeg(e);
        const exAbs = isLocalAbsPath(e) ? e : (dir ? joinFsPath(dir, e) : '');
        if (!exAbs) continue;
        const cWin = canonicalFsPath(exAbs);
        list.push(cWin);
        ancestorFlags.push(isAbsOrParent);
        if (isAbsOrParent) ancestorList.push(cWin);
        const exRaw = canonicalFsPath(exAbs, { keepRaw: true });
        if (exRaw !== cWin) {
          list.push(exRaw);
          ancestorFlags.push(isAbsOrParent);
          if (isAbsOrParent) ancestorList.push(exRaw);
        }
      }
      const res = { list, segLists: list.map(splitCanonSegs), ancestorList, ancestorFlags };
      extraTextsByDir.set(key, res);
      return res;
    };

    const dirDedupeKey = d => (d && fsCtx.isWin ? String(d).replace(/\\/g, '/').toLowerCase() : (d || ''));
    const mergeDirs = (...lists) => {
      const out = [];
      const seen = new Set();
      for (const list of lists) {
        for (const d of list) {
          const dk = dirDedupeKey(d);
          if (!seen.has(dk)) {
            seen.add(dk);
            out.push(d);
          }
        }
      }
      return out;
    };
    const mergeRawCwds = (...lists) => {
      const out = [];
      const seen = new Set();
      for (const list of lists) {
        for (const rc of list) {
          const key = dirDedupeKey(rc.base) + '\0' + (fsCtx.isWin ? String(rc.rel).replace(/\\/g, '/').toLowerCase() : rc.rel);
          if (!seen.has(key)) {
            seen.add(key);
            out.push(rc);
          }
        }
      }
      return out;
    };
    const stepRawCwds = (list, target) => {
      if (!list.length) return [];
      if (isLocalAbsPath(target)) return [];
      const segs = target.replace(/\\/g, '/').split('/').filter(Boolean);
      if (segs.length && segs.every(s => s === '.')) return [...list];
      return mergeRawCwds(list.map(rc => ({ base: rc.base, rel: rc.rel + '/' + target })));
    };
    const stepDirs = (dirs, target) => {
      const out = [];
      const wm = fsCtx.isWin ? winMountDrivePath(target) : '';
      for (const d of dirs) {
        const next = joinFsPath(d, target);
        if (!out.includes(next)) out.push(next);
        if (wm && !out.includes(wm)) out.push(wm);
      }
      return out;
    };

    // 2) 第一趟（零磁盘文字层）：追踪多候选 cd 目录（成功与失败双分支）/ 子 shell / -C / --chdir / --directory / -wd，
    //    递归判断内嵌壳、带空白引号词与命令替换，并把所有拆分后的路径候选先过文字层；全部通过后才进入磁盘层。
    let cwds = [scope.cwd];
    let rawCwds = [];
    let chainFailCwds = [];
    let chainFailRawCwds = [];
    let chainFailOverflow = false;
    let cdpathTainted = false;
    let cdStepCount = 0;
    const dirStack = [];
    const subStack = [];
    const forStack = [];
    let cwdUnknown = false;
    let cwdUnknownReason = CONTROL;
    const seenText = new Set();
    const seenStatelessEv = new Set();
    const diskQueue = [];
    let firstWeirdReason = hiddenWhy === VAR_PARTIAL ? VAR_PARTIAL : '';

    for (const ev of parsed.events) {
      if (ev.type === 'subshell_open') {
        subStack.push({
          cwds: [...cwds],
          rawCwds: [...rawCwds],
          chainFailCwds: [...chainFailCwds],
          chainFailRawCwds: [...chainFailRawCwds],
          chainFailOverflow,
          cdpathTainted,
          dirStack: dirStack.map(s => ({ cwds: [...s.cwds], rawCwds: [...s.rawCwds] })),
          forStack: forStack.map(f => ({ varName: f.varName, values: f.values ? [...f.values] : null })),
          cwdUnknown,
          cwdUnknownReason,
        });
        continue;
      }
      if (ev.type === 'subshell_close') {
        const saved = subStack.pop();
        if (!saved) return CONTROL;
        cwds = saved.cwds;
        rawCwds = saved.rawCwds;
        chainFailCwds = saved.chainFailCwds;
        chainFailRawCwds = saved.chainFailRawCwds;
        chainFailOverflow = saved.chainFailOverflow;
        cdpathTainted = saved.cdpathTainted;
        dirStack.length = 0;
        dirStack.push(...saved.dirStack);
        forStack.length = 0;
        forStack.push(...saved.forStack);
        cwdUnknown = saved.cwdUnknown;
        cwdUnknownReason = saved.cwdUnknownReason;
        continue;
      }
      if (ev.type !== 'cmd') continue;
      if (cwdUnknown) return cwdUnknownReason;

      const allToks = ev.tokens;
      const nonRedir = allToks.filter(t => !t.isRedirTarget);
      for (const t of nonRedir) {
        if (/^CDPATH=/i.test(t.raw)) cdpathTainted = true;
      }
      let firstIdx = 0;
      while (firstIdx < nonRedir.length && (/^[A-Za-z_]\w*=/.test(nonRedir[firstIdx].raw) || PS_ENV_ASSIGN_RE.test(nonRedir[firstIdx].raw))) {
        nonRedir[firstIdx].isEnvAssign = true;
        firstIdx++;
      }
      const cmdIdx = unwrapCommandIdx(nonRedir, firstIdx);
      let loopIdx = firstIdx;
      while (loopIdx < nonRedir.length && LOOP_LEAD_KW.has(nonRedir[loopIdx].raw)) loopIdx++;
      const loopHead = nonRedir[loopIdx]?.raw;
      const cmdTok = cmdIdx < nonRedir.length ? nonRedir[cmdIdx] : null;
      const cmd = cmdTok ? normCmdName(cmdTok.raw) : '';
      const cmdAlt = cmdTok ? normCmdEscaped(cmdTok.raw) : '';

      // 相同且无状态变更（非 cd/popd/eval/for/while/done、无 heredoc/CDPATH）的重复命令段只核对一次，消除重复段开销。
      const isStatefulEv = Boolean(
        (ev.heredocs && ev.heredocs.length) ||
        CD_CMDS.has(cmd) || POPD_CMDS.has(cmd) ||
        cmd === 'eval' || cmd === 'iex' || cmd === 'invoke-expression' ||
        loopHead === 'for' || loopHead === 'while' || loopHead === 'until' ||
        nonRedir.some(t => t.raw === 'done' || /^CDPATH=/i.test(t.raw)) ||
        (ev.sepAfter !== '&&' && (chainFailCwds.length || chainFailRawCwds.length || chainFailOverflow))
      );
      if (!isStatefulEv) {
        const evSig = cwds.join('\x01') + '\x02' + rawCwds.map(r => (r.base || '') + '\x03' + r.rel).join('\x01') + '\x02' +
          forStack.map(f => (f.varName || '') + '=' + (f.values ? f.values.join(',') : '')).join('\x01') + '\x02' +
          JSON.stringify(allToks.map(t => [Boolean(t.isRedirTarget), t.redirMode || '', Boolean(t.skipPathCheck), t.raw]));
        if (seenStatelessEv.has(evSig)) continue;
        seenStatelessEv.add(evSig);
      }

      // 识别改变本条命令工作目录的开关（env/make/tar/git/sudo/npm/pwsh 的 -C/--chdir/--directory/--work-tree/-wd/--prefix），
      // 不影响后续命令；认不出换到哪时按「看不全」（回环仓库内仍按回环）拦。
      let cmdCwds = [];
      const applyCmdDir = (d, dTok) => {
        if (dTok) dTok.isDirChangeVal = true;
        if (isUncOrDevicePath(d)) return REMOTE;
        if (isUrl(d) || /[$`%*?~]/.test(dTok.raw)) return PARTIAL;
        const base = cmdCwds.length ? cmdCwds : cwds;
        cmdCwds = stepDirs(base, d);
        return '';
      };
      let gitSub = '';
      for (let k = firstIdx; k < nonRedir.length; k++) {
        const t = nonRedir[k];
        if (t.skipPathCheck) continue;
        const tName = normCmdName(t.raw);
        if (tName === 'env' || tName === 'make' || tName === 'tar' || tName === 'sudo') {
          for (let j = k + 1; j < nonRedir.length; j++) {
            const v = nonRedir[j].value;
            const wv = nonRedir[j].winValue || v;
            if (v === '--') break;
            if ((v === '-C' || v === '--chdir' || v === '--directory' || (tName === 'tar' && /^-[a-zA-Z]*C$/.test(v))) && nonRedir[j + 1]) {
              const dTok = nonRedir[++j];
              const err = applyCmdDir(dTok.winValue || dTok.value, dTok);
              if (err) return err;
            } else if ((tName === 'env' || tName === 'sudo') && (v === '-D') && nonRedir[j + 1]) {
              const dTok = nonRedir[++j];
              const err = applyCmdDir(dTok.winValue || dTok.value, dTok);
              if (err) return err;
            } else if (v.startsWith('-C') && v.length > 2) {
              const err = applyCmdDir(wv.slice(2), nonRedir[j]);
              if (err) return err;
            } else if (/^--(?:chdir|directory)=/.test(v)) {
              const err = applyCmdDir(wv.slice(wv.indexOf('=') + 1), nonRedir[j]);
              if (err) return err;
            } else if (tName === 'env' && !v.startsWith('-') && !/^[A-Za-z_]\w*=/.test(nonRedir[j].raw)) {
              break;
            }
          }
        } else if (tName === 'powershell' || tName === 'pwsh') {
          for (let j = k + 1; j < nonRedir.length; j++) {
            const v = nonRedir[j].value;
            const wv = nonRedir[j].winValue || v;
            if (/^[-/](?:wd|workingdirectory)$/i.test(v) && nonRedir[j + 1]) {
              const dTok = nonRedir[++j];
              dTok.isDirChangeVal = true;
              const err = applyCmdDir(dTok.winValue || dTok.value, dTok);
              if (err) return err;
            } else if (/^[-/](?:wd|workingdirectory):(.+)$/i.test(v)) {
              nonRedir[j].isDirChangeVal = true;
              const err = applyCmdDir(wv.slice(wv.indexOf(':') + 1), nonRedir[j]);
              if (err) return err;
            } else if (/^[-/](?:c|co|com|comm|comma|comman|command)(?::.*)?$/i.test(v)) {
              break;
            }
          }
        } else if (tName === 'npm' || tName === 'pnpm' || tName === 'yarn') {
          for (let j = k + 1; j < nonRedir.length; j++) {
            const v = nonRedir[j].value;
            const wv = nonRedir[j].winValue || v;
            if (v === '--') break;
            if (/^(?:-C|--prefix|--dir|--cwd)$/.test(v) && nonRedir[j + 1]) {
              const dTok = nonRedir[++j];
              const err = applyCmdDir(dTok.winValue || dTok.value, dTok);
              if (err) return err;
            } else if (/^--(?:prefix|dir|cwd)=/.test(v)) {
              const err = applyCmdDir(wv.slice(wv.indexOf('=') + 1), nonRedir[j]);
              if (err) return err;
            }
          }
        }
      }
      if (cmd === 'git') {
        for (let k = cmdIdx + 1; k < nonRedir.length; k++) {
          const v = nonRedir[k].value;
          const wv = nonRedir[k].winValue || v;
          if (v === '-C' && nonRedir[k + 1]) {
            const dTok = nonRedir[++k];
            const err = applyCmdDir(dTok.winValue || dTok.value, dTok);
            if (err) return err;
          } else if (v.startsWith('-C') && v.length > 2) {
            const err = applyCmdDir(wv.slice(2), nonRedir[k]);
            if (err) return err;
          } else if (v === '--work-tree' && nonRedir[k + 1]) {
            const dTok = nonRedir[++k];
            const err = applyCmdDir(dTok.winValue || dTok.value, dTok);
            if (err) return err;
          } else if (v.startsWith('--work-tree=')) {
            const err = applyCmdDir(wv.slice('--work-tree='.length), nonRedir[k]);
            if (err) return err;
          } else if (v === '-c' || v === '--git-dir') {
            k++;
          } else if (!v.startsWith('-')) {
            gitSub = v.toLowerCase();
            break;
          }
        }
      }

      // 次要项：rg --pre 与 git grep -O / --open-files-in-pager 会执行外部命令，按「运行看不清的内容」拦。
      if (cmd === 'rg') {
        for (let k = cmdIdx + 1; k < nonRedir.length; k++) {
          const v = nonRedir[k].value;
          if (v === '--') break;
          if (v === '--pre' || v.startsWith('--pre=')) return HIDDEN;
        }
      } else if (cmd === 'git' && gitSub === 'grep') {
        const gIdx = nonRedir.findIndex((t, i) => i > cmdIdx && t.value.toLowerCase() === 'grep');
        if (gIdx >= 0) {
          for (let k = gIdx + 1; k < nonRedir.length; k++) {
            const v = nonRedir[k].value;
            if (v === '--') break;
            if (v === '--open-files-in-pager' || v.startsWith('--open-files-in-pager=') || /^-[a-zA-Z]*O/.test(v)) return HIDDEN;
          }
        }
      }

      const isSedInPlace = (cmd === 'sed' || cmd === 'perl' || cmd === 'awk' || cmd === 'gawk') &&
        nonRedir.slice(cmdIdx + 1).some(t => /^-(?:[a-z]*i.*|-in-place(?:=.*)?)$/i.test(t.value));
      const isGitMutate = cmd === 'git' && ['rm', 'mv', 'checkout', 'restore', 'clean', 'reset'].includes(gitSub);
      const isGitTarget = cmd === 'git' && ['add', 'show'].includes(gitSub);
      const isReadWriteCmd = READ_WRITE_CMDS.has(cmd) || READ_WRITE_CMDS.has(cmdAlt) || isSedInPlace || isGitMutate || isGitTarget;
      const segKind = MUTATE_CMDS.has(cmd) || MUTATE_CMDS.has(cmdAlt) || isSedInPlace || isGitMutate ? 'mutate'
        : TARGET_CMDS.has(cmd) || TARGET_CMDS.has(cmdAlt) || isGitTarget ? 'target' : 'argument';
      const isPlainListCmd = LIST_CMDS.has(cmd) && !nonRedir.slice(cmdIdx + 1).some(t =>
        /^(?:--recursive|-re\w*|-[a-zA-Z]*[rR][a-zA-Z]*|\/s|-dep(?:th?)?(?::.*)?)$/i.test(t.value) ||
        ((cmd === 'gci' || cmd === 'get-childitem' || cmd === 'dir') && /^-s$/i.test(t.value))
      );
      const segCheckAncestor = !CD_CMDS.has(cmd) && !POPD_CMDS.has(cmd) && !isPlainListCmd;

      const segCwds = mergeDirs(cwds, cmdCwds);
      const nestedCwds = cmdCwds.length ? cmdCwds : cwds;
      const hasCmdInSeg = nonRedir.some(t => !t.skipPathCheck && normCmdName(t.raw) === 'cmd');
      const isShellRunner = SHELL_C_CMDS.has(cmd) || cmd === 'cmd' || cmd === 'powershell' || cmd === 'pwsh' ||
        cmd === 'eval' || cmd === 'iex' || cmd === 'invoke-expression';

      const runNestedCmd = (subCmd, subCwd, { inSub = false, isCmd = false, fromQuoted = false, shell: target = shell } = {}) => {
        if (isTimeBudgetExceeded(fsCtx)) return PARTIAL;
        const subKey = `${depth + 1}\0${subCwd || ''}\0${inSub ? '1' : '0'}\0${isCmd ? '1' : '0'}\0${fromQuoted ? '1' : '0'}\0${target || ''}\0${hasFunction}\0${subCmd}`;
        if (fsCtx.subSeen.has(subKey)) return '';
        if (fsCtx.subBudget.count >= fsCtx.subBudget.limit) return PARTIAL;
        fsCtx.subBudget.count++;
        const why = phoneCommandBlock(subCmd, checkDir, { ...scope, cwd: subCwd, fsCtx, shell: target, _hasFunction: hasFunction,
          _inSubst: inSub, _cmdMode: isCmd, _fromQuotedArg: fromQuoted }, depth + 1);
        if (!why) fsCtx.subSeen.add(subKey);
        return why;
      };
      const runNestedAcrossCwds = (subCmd, opts = {}) => {
        for (const d of nestedCwds) {
          const why = runNestedCmd(subCmd, d, opts);
          if (why) return why;
        }
        return '';
      };

      const checkCandAcrossCwds = (val, { tokKind, skipProtectedName = false, fromInnerQuoteStrip = false, isLocalFilePos = false, isGitRev = false, hasEscapedSlash = false, tokCheckAncestor = false }) => {
        for (const dir of segCwds) {
          const et = getExtraTexts(dir);
          if (et.remote) return REMOTE;
          const k = (dir || '') + '\0' + tokKind + '\0' + (skipProtectedName ? '1' : '0') + '\0' + (fromInnerQuoteStrip ? '1' : '0') + '\0' + (isLocalFilePos ? '1' : '0') + '\0' + (tokCheckAncestor ? '1' : '0') + '\0' + val;
          if (!seenText.has(k)) {
            seenText.add(k);
            if (++fsCtx.textBudget.count > fsCtx.textBudget.limit) return PARTIAL;
            if ((fsCtx.textBudget.count & 31) === 0 && isTimeBudgetExceeded(fsCtx)) return PARTIAL;
            const textOpts = {
              cwd: dir,
              extra: extraList,
              extraTexts: et.list,
              extraSegLists: et.segLists,
              ancestorExtraTexts: et.ancestorList,
              ancestorExtraFlags: et.ancestorFlags,
              hasAnyWinDrive: baseHasWinDrive || Boolean(dir && isWinDrivePath(dir)),
              kind: tokKind,
              skipProtectedName,
              fromInnerQuoteStrip,
              isLocalFilePos,
              isGitRev,
              hasEscapedSlash,
              checkAncestor: tokCheckAncestor,
              fsCtx,
            };
            const tInfo = checkPathTextLayer(val, textOpts);
            if (tInfo.block) return tInfo.block;
            if (tInfo.weirdReason && !firstWeirdReason) firstWeirdReason = tInfo.weirdReason;
            if (!tInfo.skipDisk || tInfo.hasShortName) {
              diskQueue.push({ val, cwd: dir, kind: tokKind, skipProtectedName, checkAncestor: tokCheckAncestor, textInfo: tInfo, rawCwds: rawCwds.length ? [...rawCwds] : null });
            }
          }
        }
        return '';
      };

      // 先递归判断显式内嵌壳命令（bash/sh -c、cmd /c /k /r /d/c、powershell/pwsh、eval、iex），保留精确的 HIDDEN 原因。
      const nestedList = extractNestedShellCommands(nonRedir, raw);
      for (const item of nestedList) {
        const innerWhy = runNestedAcrossCwds(item.cmd, { isCmd: item.cmdMode, shell: item.shell });
        if (innerWhy) return innerWhy;
      }

      // M1：在 find -exec / -execdir / -ok / -okdir 后跳过 \; / + 结束符（含 Windows 切出的 \ 紧跟 ;）。
      const findExecIdx = cmd === 'find'
        ? allToks.findIndex(t => /^-(?:exec|execdir|ok|okdir)$/.test(t.value))
        : -1;
      const orderedToks = [];
      for (let ti = 0; ti < allToks.length; ti++) {
        const tok = allToks[ti];
        if (findExecIdx >= 0 && ti > findExecIdx && (
          tok.raw === '\\;' || tok.raw === '+' || tok.raw === ';' || (tok.raw === '\\' && raw[tok.end] === ';')
        )) {
          continue;
        }
        if (tok.isRedirTarget) orderedToks.push(tok);
      }
      for (let ti = 0; ti < allToks.length; ti++) {
        const tok = allToks[ti];
        if (findExecIdx >= 0 && ti > findExecIdx && (
          tok.raw === '\\;' || tok.raw === '+' || tok.raw === ';' || (tok.raw === '\\' && raw[tok.end] === ';')
        )) {
          continue;
        }
        if (!tok.isRedirTarget) orderedToks.push(tok);
      }

      // 先核对本段所有未豁免参数的命令替换、文字层路径/通配符/网络路径、以及未豁免引号/操作符/转义空白词递归（重定向目标优先）
      const seenSegTok = new Set();
      for (const tok of orderedToks) {
        if (!tok.skipSubstCheck && HAS_SUBST_RAW_RE.test(tok.raw)) {
          const { subs, unclosed: subUnclosed } = extractSubstitutions(tok.raw);
          if (subUnclosed) return PARTIAL;
          for (const subCmd of subs) {
            const subWhy = runNestedAcrossCwds(subCmd, { inSub: true });
            if (subWhy) return subWhy;
          }
        }
        if (tok.skipPathCheck) continue;
        const tokKind = (tok.isRedirTarget && tok.redirMode === 'out') || tok.forceMutate ? 'mutate' : segKind;
        const tokCheckAncestor = segCheckAncestor && !tok.isDirChangeVal && !tok.isEnvAssign;
        const segTokKey = tok.raw + '\0' + tokKind + '\0' + (tok === cmdTok ? '1' : '0') + '\0' +
          (tok.isLocalFilePos ? '1' : '0') + '\0' + (tok.isRedirTarget ? '1' : '0') + '\0' +
          (tokCheckAncestor ? '1' : '0') + '\0' + (tok.isCurlAtFile ? '1' : '0') + '\0' +
          (tok.isGitRev ? '1' : '0') + '\0' + (tok.allowQuotedBrace ? '1' : '0') + '\0' + (tok.isHereString ? '1' : '0');
        if (seenSegTok.has(segTokKey)) continue;
        seenSegTok.add(segTokKey);

        // M4：for 循环内，将已绑定的循环变量按 in 后面写明的具体词 / 通配展开并逐一核对。
        let boundVals = null;
        if (tok !== cmdTok && !tok.safeHeredoc && forStack.length && tok.hasVarExpand) {
          boundVals = resolveForBoundValues(tok, forStack);
          if (boundVals) {
            tok.boundVarsResolved = true;
            for (const bv of boundVals) {
              const synthTok = {
                raw: bv, value: bv, winValue: bv, posixValue: bv,
                quotedOnly: false, hasQuoteChar: false, hasPosixCharEscape: false,
                isLocalFilePos: tok.isLocalFilePos, isRedirTarget: tok.isRedirTarget,
                isCurlAtFile: tok.isCurlAtFile, isGitRev: tok.isGitRev,
                allowQuotedBrace: tok.allowQuotedBrace,
              };
              const { candidates: bCands, overflow: bOver } = extractPathCandidates(synthTok, cmd, { isWin: fsCtx.isWin, braceCache: fsCtx.braceCache });
              if (bOver && !firstWeirdReason) firstWeirdReason = PARTIAL;
              for (const { val, skipProtectedName, fromInnerQuoteStrip } of bCands) {
                const cWhy = checkCandAcrossCwds(val, {
                  tokKind, skipProtectedName, fromInnerQuoteStrip,
                  isLocalFilePos: Boolean(tok.isLocalFilePos || tok.isRedirTarget),
                  isGitRev: Boolean(tok.isGitRev),
                  hasEscapedSlash: false,
                  tokCheckAncestor,
                });
                if (cWhy) return cWhy;
              }
            }
          }
        }

        if (!boundVals) {
          const { candidates, overflow } = extractPathCandidates(tok, cmd, { isWin: fsCtx.isWin, braceCache: fsCtx.braceCache });
          if (overflow && !firstWeirdReason) firstWeirdReason = PARTIAL;
          for (const { val, skipProtectedName, fromInnerQuoteStrip } of candidates) {
            const cWhy = checkCandAcrossCwds(val, {
              tokKind, skipProtectedName, fromInnerQuoteStrip,
              isLocalFilePos: Boolean(tok.isLocalFilePos || tok.isRedirTarget),
              isGitRev: Boolean(tok.isGitRev),
              hasEscapedSlash: Boolean(tok.hasEscapedSlash),
              tokCheckAncestor,
            });
            if (cWhy) return cWhy;
          }
        }

        // L6 + M2：值里含带空白引号串、[<>|;&] 或反斜杠转义空白时一律递归核对；here-string 喂给壳时同样递归。
        if (!tok.safeHeredoc && !tok.skipQuoteCmdRecurse) {
          const useCmdMode = Boolean(hasCmdInSeg || tok.hasCmdMetaInSingleQuote);
          const recurseVals = boundVals || [tok.winValue || tok.value];
          const hasEscapedWs = !boundVals && /\\\s/.test(tok.raw);
          for (const valStr of recurseVals) {
            const trimmedVal = valStr.trim();
            const isBareProcSubst = /^[<>]\(.*\)$/.test(trimmedVal);
            const isPureShellPunct = /^[<>|;&]+$/.test(trimmedVal);
            const hasShellOp = /[<>|;&]/.test(valStr) && !isKnownRemoteUrl(valStr) && !isBareProcSubst && !isPureShellPunct;
            const shouldRecurseVal = Boolean(trimmedVal && trimmedVal !== raw.trim()) && (
              (tok.hasQuoteChar && /\S\s+\S/.test(valStr)) ||
              hasEscapedWs ||
              hasShellOp
            );
            if (shouldRecurseVal) {
              const qWhy = runNestedAcrossCwds(valStr, { isCmd: useCmdMode, fromQuoted: !isShellRunner });
              if (qWhy) return qWhy;
              const leadSwitch = /^([/-](?:c|k|r|command))\s+(.+)$/is.exec(trimmedVal);
              if (leadSwitch) {
                const sWhy = runNestedAcrossCwds(leadSwitch[2], { isCmd: /^\/[ckr]$/i.test(leadSwitch[1]) || useCmdMode, fromQuoted: !isShellRunner });
                if (sWhy) return sWhy;
              }
              const eq = valStr.indexOf('=');
              if (eq > 0 && eq < valStr.length - 1 && !/[\s<>|;&]/.test(valStr.slice(0, eq))) {
                let rhs = valStr.slice(eq + 1);
                if (rhs.startsWith('!')) rhs = rhs.slice(1);
                if ((/\S\s+\S/.test(rhs) || /[<>|;&]/.test(rhs)) && !isKnownRemoteUrl(rhs)) {
                  const rWhy = runNestedAcrossCwds(rhs, { isCmd: useCmdMode, fromQuoted: !isShellRunner });
                  if (rWhy) return rWhy;
                }
              }
            } else if (tok.isHereString && (SHELL_C_CMDS.has(cmd) || cmd === 'cmd' || cmd === 'powershell' || cmd === 'pwsh') && trimmedVal) {
              const hsWhy = runNestedAcrossCwds(valStr, { isCmd: cmd === 'cmd' });
              if (hsWhy) return hsWhy;
            }
          }
        }

        // 裁定 4.1 & 裁定 6 & M2/M4：读写类命令参数或重定向目标里带未绑定变量、命令输出、$'...'、反引号、~用户名、POSIX 字符转义按看不全拦。
        if (tok !== cmdTok && !tok.safeHeredoc) {
          const checkDynamic = tok.isRedirTarget || (isReadWriteCmd && !(DOWNLOAD_CMDS.has(cmd) && !tok.isLocalFilePos && isKnownRemoteUrl(tok.value)));
          const unresolvedVar = (tok.hasVarExpand && !tok.boundVarsResolved) || tok.hasPctVar;
          const otherDynamic = tok.hasAnsiCQuote || tok.hasTildeUser || tok.hasBacktick ||
            (!fsCtx.isWin && tok.hasPosixCharEscape && !isWinDrivePath(tok.value) && !WIN_ONLY_CMDS.has(cmd));
          if (checkDynamic && (unresolvedVar || otherDynamic)) {
            if (!firstWeirdReason) firstWeirdReason = unresolvedVar ? VAR_PARTIAL : PARTIAL;
          }
        }
      }

      // L9：递归读取类命令没写路径时，把候选当前目录当扫描范围核对（含文字层与磁盘层 rawCwds）。
      if (needsImplicitCwdScan(cmd, gitSub, nonRedir, cmdIdx, isPlainListCmd)) {
        const implicitWhy = checkCandAcrossCwds('.', {
          tokKind: segKind,
          skipProtectedName: true,
          isLocalFilePos: true,
          tokCheckAncestor: true,
        });
        if (implicitWhy) return implicitWhy;
      }

      // M4：维护 for / while / until / done 循环变量绑定栈。
      if (loopHead === 'for') {
        const varTok = nonRedir[loopIdx + 1];
        const inTok = nonRedir[loopIdx + 2];
        if (varTok && /^[A-Za-z_]\w*$/.test(varTok.raw) && inTok && inTok.raw === 'in') {
          const inToks = nonRedir.slice(loopIdx + 3);
          let bindVals = [];
          let okBind = inToks.length >= 1 && inToks.length <= 32;
          for (const it of inToks) {
            if (!okBind) break;
            if (it.hasPctVar || it.hasAnsiCQuote || it.hasBacktick || it.hasTildeUser || HAS_SUBST_RAW_RE.test(it.raw) || it.hasEscapedQuote || it.hasPosixCharEscape) {
              okBind = false;
              break;
            }
            if (it.hasVarExpand) {
              const nestedVals = resolveForBoundValues(it, forStack);
              if (!nestedVals || nestedVals.some(v => hasDotDotSeg(v))) { okBind = false; break; }
              bindVals.push(...nestedVals);
            } else {
              const v = it.winValue || it.value;
              if (!v || hasDotDotSeg(v)) { okBind = false; break; }
              bindVals.push(v);
            }
            if (bindVals.length > 32) { okBind = false; break; }
          }
          forStack.push({ varName: varTok.value, values: okBind ? bindVals : null });
        } else {
          forStack.push({ varName: varTok && /^[A-Za-z_]\w*$/.test(varTok.raw) ? varTok.value : null, values: null });
        }
      } else if (loopHead === 'while' || loopHead === 'until') {
        forStack.push({ varName: null, values: null });
      }
      // 只有段首（跳过 do/then/else/{ 后）是 done 才出栈；echo done 之类的参数不算
      if (loopHead === 'done' && forStack.length) forStack.pop();

      // L5：heredoc 正文仅在白名单内免检（未加引号的 <<EOF 仍扫命令替换与变量路径）；其余命令一律递归核对正文。
      if (ev.heredocs && ev.heredocs.length) {
        const exemptHd = !hasFunction && isExemptHeredocCmd(ev, nonRedir, firstIdx, inSubst, raw);
        for (const hd of ev.heredocs) {
          if (!exemptHd) {
            if (hd.body.trim()) {
              const hdWhy = runNestedAcrossCwds(hd.body, { inSub: true, isCmd: cmd === 'cmd' });
              if (hdWhy) return hdWhy;
            }
          } else if (!hd.quotedDelim) {
            if (HAS_SUBST_RAW_RE.test(hd.body)) {
              const { subs, unclosed: subUnclosed } = extractSubstitutions(hd.body);
              if (subUnclosed) return PARTIAL;
              for (const subCmd of subs) {
                const subWhy = runNestedAcrossCwds(subCmd, { inSub: true });
                if (subWhy) return subWhy;
              }
            }
            if (hd.body.includes('${')) {
              const hdWhy = runNestedAcrossCwds(hd.body, { inSub: true });
              if (hdWhy) return hdWhy;
            }
          }
        }
      }

      // 裁定 4.3 + L8：eval / iex 里含 cd 时后续工作目录未知；cd 追踪「成功」与「失败」及物理路径候选，超上限判看不全，不截断。
      if ((cmd === 'eval' || cmd === 'iex' || cmd === 'invoke-expression') &&
          nonRedir.slice(cmdIdx + 1).some(t => /\b(?:cd|chdir|pushd|popd|set-location|sl|push-location|pop-location)\b/i.test(t.value))) {
        cwdUnknown = true;
        cwdUnknownReason = PARTIAL;
      } else if (CD_CMDS.has(cmd)) {
        if (++cdStepCount > 32) {
          cwdUnknown = true;
          cwdUnknownReason = PARTIAL;
        } else if (cdpathTainted) {
          cwdUnknown = true;
          cwdUnknownReason = PARTIAL;
        } else {
          const target = parseCdTarget(nonRedir.slice(cmdIdx));
          if (!target) {
            cwdUnknown = true;
            cwdUnknownReason = CONTROL;
          } else {
            if (cmd === 'pushd' || cmd === 'push-location') {
              dirStack.push({ cwds: [...cwds], rawCwds: [...rawCwds] });
            }
            const succeeded = stepDirs(cwds, target);
            const tSegs = target.replace(/\\/g, '/').split('/').filter(Boolean);
            const dotIdx = tSegs.indexOf('..');
            let nextRawCwds = stepRawCwds(rawCwds, target);
            if (dotIdx >= 0) {
              const added = [];
              for (const d of cwds) {
                if (d) added.push({ base: d, rel: target });
              }
              nextRawCwds = mergeRawCwds(nextRawCwds, added);
            }
            if (ev.sepAfter === '&&') {
              chainFailCwds = mergeDirs(chainFailCwds, cwds);
              chainFailRawCwds = mergeRawCwds(chainFailRawCwds, rawCwds);
              if (chainFailCwds.length > MAX_CANDIDATE_CWDS || chainFailRawCwds.length > MAX_CANDIDATE_CWDS) {
                chainFailOverflow = true;
              }
              cwds = succeeded;
              rawCwds = nextRawCwds;
            } else {
              cwds = mergeDirs(succeeded, cwds);
              rawCwds = mergeRawCwds(nextRawCwds, rawCwds);
            }
            if (cwds.length > MAX_CANDIDATE_CWDS || rawCwds.length > MAX_CANDIDATE_CWDS) {
              cwdUnknown = true;
              cwdUnknownReason = PARTIAL;
            }
          }
        }
      } else if (POPD_CMDS.has(cmd)) {
        if (!dirStack.length) {
          cwdUnknown = true;
          cwdUnknownReason = CONTROL;
        } else {
          const popped = dirStack.pop();
          cwds = ev.sepAfter === '&&' ? popped.cwds : mergeDirs(popped.cwds, cwds);
          rawCwds = ev.sepAfter === '&&' ? popped.rawCwds : mergeRawCwds(popped.rawCwds, rawCwds);
          if (cwds.length > MAX_CANDIDATE_CWDS || rawCwds.length > MAX_CANDIDATE_CWDS) {
            cwdUnknown = true;
            cwdUnknownReason = PARTIAL;
          }
        }
      }

      if (ev.sepAfter !== '&&' && (chainFailCwds.length || chainFailRawCwds.length || chainFailOverflow)) {
        if (chainFailOverflow) {
          cwdUnknown = true;
          cwdUnknownReason = PARTIAL;
        } else {
          cwds = mergeDirs(cwds, chainFailCwds);
          rawCwds = mergeRawCwds(rawCwds, chainFailRawCwds);
          if (cwds.length > MAX_CANDIDATE_CWDS || rawCwds.length > MAX_CANDIDATE_CWDS) {
            cwdUnknown = true;
            cwdUnknownReason = PARTIAL;
          }
        }
        chainFailCwds = [];
        chainFailRawCwds = [];
        chainFailOverflow = false;
      }
    }

    // 整条命令文字级 UNC 兜底（放在受保护目录文字层核对之后，免得把 Linux 的 ///home/u/private 抢报成连别的机器）
    const uncFallbackWhy = checkUncTextFallback(uncMaskedRaw);
    if (uncFallbackWhy) return uncFallbackWhy;

    if (parsed.ambiguousSubshell) return CONTROL;
    if (firstWeirdReason) return firstWeirdReason;

    // 3) 第二趟（磁盘层）：仅对确认是本机路径的候选解符号链接与 8.3 短文件名；预算或耗时用完按「看不全」拦。
    const appRootReal = scope.appRootReal || fsCtx.appRootReal || (fsCtx.appRootReal = resolveReal(fsCtx.appRoot, fsCtx, { mustExist: true }));
    if (appRootReal.budgetExceeded) return PARTIAL;
    if (!appRootReal.ok) return appRootReal.remote ? REMOTE : CONTROL;

    const cwdCache = new Map();
    const resolveDirState = dir => {
      if (!dir) return { cwdRes: null, extraReals: null };
      if (cwdCache.has(dir)) return cwdCache.get(dir);
      if (isUncOrDevicePath(dir)) return { fail: true, remote: true };
      const cwdRes = resolveReal(dir, fsCtx, { cwd: dir });
      if (cwdRes.budgetExceeded) return { fail: true, budgetExceeded: true };
      if (!cwdRes.ok) return { fail: true, remote: cwdRes.remote };
      const er = resolveExtraReals(extraList, dir, fsCtx);
      if (er.fail) return er;
      const state = { cwdRes, extraReals: er.reals, ancestorExtraReals: er.ancestorReals };
      cwdCache.set(dir, state);
      return state;
    };

    for (const item of diskQueue) {
      const dirState = resolveDirState(item.cwd);
      if (dirState.budgetExceeded) return PARTIAL;
      if (dirState.fail) return dirState.remote ? REMOTE : CONTROL;
      const why = checkPathDiskLayer(item.val, item.textInfo, {
        cwd: item.cwd,
        extra: extraList,
        kind: item.kind,
        checkAncestor: item.checkAncestor,
        appRootReal,
        cwdRes: dirState.cwdRes,
        extraReals: dirState.extraReals,
        ancestorExtraReals: dirState.ancestorExtraReals,
        skipProtectedName: item.skipProtectedName,
        fsCtx,
      });
      if (why) return why;
      // cd -P lnk-ok/.. 这类带符号链接和 .. 的目录切换，按物理真实目录再核一次
      if (item.rawCwds && !isLocalAbsPath(item.val)) {
        for (const rc of item.rawCwds) {
          const physDir = resolveRealPhysical(rc.base, rc.rel, fsCtx, { cwd: rc.base });
          if (!physDir) continue;
          if (physDir.budgetExceeded) return PARTIAL;
          if (!physDir.ok) return physDir.remote ? REMOTE : CONTROL;
          const pDirState = resolveDirState(physDir.realNative || physDir.real);
          if (pDirState.budgetExceeded) return PARTIAL;
          if (pDirState.fail) return pDirState.remote ? REMOTE : CONTROL;
          const pWhy = checkPathDiskLayer(item.val, item.textInfo, {
            cwd: physDir.realNative || physDir.real,
            extra: extraList,
            kind: item.kind,
            checkAncestor: item.checkAncestor,
            appRootReal,
            cwdRes: pDirState.cwdRes,
            extraReals: pDirState.extraReals,
            ancestorExtraReals: pDirState.ancestorExtraReals,
            skipProtectedName: item.skipProtectedName,
            fsCtx,
          });
          if (pWhy) return pWhy;
        }
      }
    }

    return '';
  } catch {
    return PARTIAL;
  }
}

// → { rule, bad?: 为什么不收, wide?: 为什么算范围太大 }
function checkRule(rule) {
  if (typeof rule !== 'string') return { rule: String(rule), bad: '不是文字' };
  const m = rule.match(RULE_RE);
  if (!m) return { rule, bad: '格式不对（应为 工具名 或 工具名(参数)）' };
  const tool = rule.split('(')[0], arg = m[1] === undefined ? null : m[1].trim();
  if (arg === null) return WIDE_TOOLS.has(tool) ? { rule, wide: `不带参数 = 所有 ${tool} 操作都不再问` } : { rule };
  if (/^(\*+|:\*|\*\*\/\*|\/\*\*?)$/.test(arg)) return { rule, wide: '参数是通配，等于全部放行' };
  if (SECRET_PATH.test(arg)) return { rule, wide: '涉及密钥目录' };
  if (tool === 'Bash') {
    if (ANY_CMD.test(arg)) return { rule, wide: '能借它跑任意命令' };
    for (const [re, why] of DANGER_BASH) if (re.test(arg)) return { rule, wide: why };
  }
  return { rule };
}

// 规则列表 + 目标文件 + 是否含大范围规则 → 签名里绑定的哈希（本机页面用同样的算法）
function rulesHash(file, rules, wide) {
  return crypto.createHash('sha256').update(JSON.stringify(['vpsc-allow-1', file, rules, Boolean(wide)])).digest('hex');
}

// 只认主目录里 .claude/ 或 .claude-<账号>/ 下的 settings.json / settings.local.json，沿途不许有符号链接
function targetFile(home, file) {
  const raw = String(file || '').replace(/^~(?=\/|$)/, home);
  if (!path.isAbsolute(raw)) throw new Error('目标文件要写完整路径');
  const f = path.normalize(raw), dir = path.dirname(f), name = path.basename(f);
  if (!['settings.json', 'settings.local.json'].includes(name)) throw new Error('只能写 settings.json 或 settings.local.json');
  if (!/^\.claude(-[\w-]+)?$/.test(path.basename(dir))) throw new Error('只能写 .claude 目录里的设置');
  const realHome = fs.realpathSync(home);
  const parent = path.dirname(dir);
  let realParent;
  try { realParent = fs.realpathSync(parent); } catch { throw new Error('目录不存在：' + parent); }
  const rel = path.relative(realHome, realParent);
  if (realParent !== parent || rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('只能写主目录里的设置（不许经过符号链接）');
  for (const p of [dir, f]) {
    let st; try { st = fs.lstatSync(p); } catch { continue; }
    if (st.isSymbolicLink()) throw new Error('不能写符号链接：' + p);
    if (p === dir ? !st.isDirectory() : !st.isFile()) throw new Error('类型不对：' + p);
  }
  return f;
}

function readSettings(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return {}; throw e; }
  if (!text.trim()) return {};
  let o;
  try { o = JSON.parse(text); } catch { throw new Error('现有文件不是合法 JSON，没有改它：' + file); }
  if (!o || typeof o !== 'object' || Array.isArray(o)) throw new Error('现有文件不是 JSON 对象，没有改它');
  return o;
}
function currentAllow(file) {
  const o = readSettings(file);
  return Array.isArray(o.permissions?.allow) ? o.permissions.allow.filter((x) => typeof x === 'string') : [];
}

// 只追加 permissions.allow，其他内容原样保留
function merge(o, rules) {
  const out = { ...o };
  const perms = out.permissions && typeof out.permissions === 'object' && !Array.isArray(out.permissions) ? { ...out.permissions } : {};
  if (perms.allow !== undefined && !Array.isArray(perms.allow)) throw new Error('现有 permissions.allow 不是列表，没有改它');
  const allow = [...(perms.allow || [])];
  const added = [], already = [];
  for (const r of rules) (allow.includes(r) ? already : (allow.push(r), added)).push(r);
  perms.allow = allow; out.permissions = perms;
  return { json: out, added, already };
}

// b = { id: 文件, rules, wide, sha256 }，调用前已验窗口签名
function apply(home, b) {
  const file = targetFile(home, b.id);
  if (file !== b.id.replace(/^~(?=\/|$)/, home)) throw new Error('目标文件路径要写规范形式');
  const rules = b.rules;
  if (!Array.isArray(rules) || !rules.length || rules.length > MAX_RULES) throw new Error(`规则要 1–${MAX_RULES} 条`);
  if (new Set(rules).size !== rules.length) throw new Error('规则有重复');
  const checked = rules.map(checkRule);
  const bad = checked.find((c) => c.bad);
  if (bad) throw new Error(`规则「${bad.rule.slice(0, 60)}」${bad.bad}`);
  const wide = checked.filter((c) => c.wide);
  if (wide.length && b.wide !== true) throw new Error(`有 ${wide.length} 条范围太大，要在挑选里单独确认`);
  if (b.sha256 !== rulesHash(b.id, rules, b.wide === true)) throw new Error('规则和签名对不上，请重新确认');
  const r = merge(readSettings(file), rules);
  if (r.added.length) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    if (!writeJson(file, r.json, 2)) throw new Error('写文件失败：' + file);
  }
  return { file, added: r.added, already: r.already, wide: wide.length };
}

module.exports = { checkRule, rulesHash, targetFile, currentAllow, merge, apply, MAX_RULES, MAX_FS_CALLS,
  DANGER_BASH, SECRET_PATH, PROTECTED, PROTECTED_NAME, RISKY, SUDO_FIREWALL, PATCH_SUDO_FIREWALL,
  mergeBlock, mergeFileRisks, phoneCommandBlock, phonePathBlock };
