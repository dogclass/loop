'use strict';
// 放在 remote：独立部署的控制面也能读取同一张表。共用文件里的入口按 routes 在分发前拦截。
// 「需要云端账号」列（cloud，第 4a 批 ④）：为 true 的功能要先登录回环云端，没登录时界面写「登录云端后可用」。
// 登录由云端服务确认（设备码），本表只标哪些功能要它；目前有「业务信号自动成单」「手机接力」两行。
const loopBrand = { title: '回环', data: 'VPSCLoop', runtime: 'loop-node.exe', window: 'loop-ui.exe' };

// 回环登录和 VPS 控制台的账号页链接共用云端地址。VPS 版不带 cloud-account.js。
const OFFICIAL_BASE = 'https://loop.dogclass.cn';
function defaultCloudBase(env = process.env) {
  const raw = String(env.VPSC_CLOUD_BASE || '').trim();
  if (!raw) return OFFICIAL_BASE;
  try { return checkCloudBase(raw); } catch { return OFFICIAL_BASE; }
}
// 只认 https，或本机 http://127.0.0.1（测试、自己在本机起云端）；只留源站，不要路径和账号密码
function checkCloudBase(raw) {
  let u;
  try { u = new URL(String(raw || '').trim()); } catch { throw Error('云端地址格式不对'); }
  if (u.username || u.password || !(u.protocol === 'https:' || u.protocol === 'http:' && u.hostname === '127.0.0.1')) throw Error('云端地址要用 https://（本机测试可以用 http://127.0.0.1）');
  return u.origin;
}

function feature(description, loop, files, routes) {
  return { description, personal: true, product: true, loop, cloud: false, files, routes: routes ? routes.split(' ') : [] };
}
const table = {
  plugins: feature('签名插件与验收验证器', true, ['remote/plugins.js', 'remote/plugin-manifest.js', 'remote/plugin-sandbox.js', 'remote/plugin-channel.js', 'remote/mail-signal.js', 'remote/plugins', 'local/public/plugins.js'], '/flow/plugins'),
  changeReview: feature('节点撤销、整轮撤销、Git 差异与轮次查看、选用检查点、从指定轮返工及任务交棒（handoff）', true, ['remote/flow-view.js', 'remote/flow-file.js'], '/flow/view /flow/file /flow/round /flow/action'),
  actionRegistry: feature('动作注册表、项目文件列表与统一动作入口', true, ['remote/actions.js'], '/flow/actions /flow/act /flow/project-files'),
  toolsSkills: feature('技能与工具（MCP 插件与 Skills 统一管理、跨家同步、目录与 GitHub 检查）', true, ['remote/tools.js', 'remote/tools-toml.js', 'remote/tools-catalog.js', 'remote/tools-catalog.json', 'remote/tools-catalog-data.json', 'remote/tools-directory.js', 'remote/tools-policy.json', 'remote/tools-policy.js', 'remote/tools-overrides.js', 'remote/tools-own.js', 'remote/tools-nominate.js', 'remote/tools-icons.js', 'remote/tools-control.js', 'remote/tools-taxonomy.js', 'remote/tools-score.js', 'remote/tools-quarantine.js', 'remote/tools-switch.js', 'remote/tools-refresh'], '/flow/tools /flow/tools/catalog /flow/tools/inspect'),
  configUpdates: feature('节点配置、MCP 设置及会话游标的并发写入保护', true, ['remote/file-update.js']),
  nodeScheduling: feature('节点在线历史与调度档位', true, ['remote/node-presence.js'], '/flow/nodes'),
  workflowRules: feature('打回规则、认可做法和北京时间日期括注', true, ['remote/reldate.js'], '/flow/rules /flow/rule-drafts'),
  accounts: feature('账号登录、切换、去重、移除及清理，回环 Windows 反重力按槽位存令牌', true, ['remote/platform/agy-credential.ps1','remote/platform/account-lockers.ps1','remote/account-reap.js','remote/account-dedupe.js','remote/platform/account-procs.js'],
    '/accounts /ai/accounts /ai/current /ai/duplicates /ai/account-remove /ai/account-reap /ai/login'),
  agyMaster: feature('反重力 ACP 主控', true, ['remote/flow-chat-agy.js'], '/flow/masters'),
  acpAgents: { ...feature('读取自定义 ACP Agent', false, [], ''), personal: false, product: false },
  opencodeAuth: feature('只读 OpenCode 凭据，供派单、判档和余额查询共用', true, ['remote/opencode-auth.js'], ''),
  loopProviders: { ...feature('回环按量账号卡片和本机 DeepSeek 判档', true, [], ''), personal: false, product: false },
  quotaProbe: feature('查询订阅额度和供应商余额', true, ['remote/quota-watch.js','remote/ai-balance.js'], '/usage /ai/quota /ai/balance'),
  acctPick: feature('工作流挑号、冷却及额度提示', true, ['remote/flow-acct.js','remote/flow-acct-cost.js'], '/flow/account-rank /flow/acct-pick /flow/cool /flow/idle-sources'),
  usageLocal: feature('读取本机会话统计用量', true, ['remote/codex-usage-files.js', 'local/ledger.js'], '/ai/stats /api/ledger-local'),
  desktop: feature('远程桌面、声音和视频流', false, ['remote/desktop.sh','remote/rotate-fec.sh','remote/web/viewer.html','local/stream.js'],
    '/desktop /desktop/fps /desktop/stream /desktop/sound /desktop/input /stream/fec-client /audio /clip/image /api/stream/start /api/stream/state /api/desktop/password'),
  term: feature('网页终端、终端工作台与闲置会话巡查', false, ['remote/tmux-idle.js','remote/term.sh','remote/claude-wb.sh','remote/web/wb-bar.js','remote/sessions.js'],
    '/workbench /browser-ticket /tmux /tmux/idle-policy /tmux/idle-log /tmux/kill /tmux/send /tmux/links /sessions /handoff /collab /api/codex-weblogin'),
  // 主控对话：用用户自己装、自己登录的官方 claude（订阅或 API key 都行），不经手凭据；回环版也有
  chat: feature('主控对话、换账号及跨家交棒（handoff）', true, ['remote/flow-chat.js'], '/flow/chat /flow/chats /flow/chat-cmds /flow/chat-auto-switch'),
  codeMode: feature('回环 Code 模式本机会话、改动审阅与撤销', true, ['remote/code-session.js', 'remote/code-view.js', 'remote/code-fork.js', 'remote/code-perm-mcp.js', 'remote/code-codex.js'], '/flow/code'),
  vpsOps: feature('服务器、文件、同步、存档、备份和网络运维', false, [
    'remote/ops.js','remote/sync.js','remote/sync-conf.js','remote/shadow.js','remote/shadow-hook.js','remote/backup.js','remote/push.js','remote/brief.js',
    'local/backup.js','local/ops.js','local/sync.js','local/sync-folders.js','local/public/ops.js','local/public/sync.js','local/public/changes.js',
    'remote/install.sh','remote/harden.sh','remote/setup','remote/vpsc-render.js','remote/vpsc-notify.js','remote/notify-hook.js',
  ], '/sys /diag /speed /overview /listening /env /components /maint /logs /mcp /chats/file /chats/index /fs/list /fs/download /fs/upload /fs/mkdir /shadow/list /shadow/log /shadow/show /shadow/diff /shadow/conf /shadow/snap /shadow/undo /shadow/restore /shadow/reset /shadow/prune /sync/info /sync/client /sync/api /sync/summary /flow/backup /flow/backup-key /flow/backup-run /flow/backup-download /flow/backup-pulled /api/config /api/diag /api/backup /api/backup/dir /api/backup/key /api/backup/pull /api/sync /api/sync/act /api/sync/conflicts /api/sync/folder /api/sync/limits /api/sync/ls /api/sync/on /api/sync/resolve /api/sync/restore /api/sync/reveal /api/sync/state /api/sync/summary /api/sync/versions /api/forwards /api/bridges /api/rescue /api/hostkey /api/chats /api/tunnel /api/tunnel/restart /api/kiwivm /api/snapshots /api/notify /push /notify /flow/free-health'),
  setup: { ...feature('服务器登录和搭建向导', false, [
    'local/setup.js','local/host-keys.js','local/public/setup.html','local/public/setup.css',
    'local/public/login.html','local/public/login.js','local/public/hostkey.js','local/public/wizard.js','local/askpass.cmd','local/askpass.js',
  ], '/api/setup'), personal: false },
  productUpdate: { ...feature('在线更新（发行版、回环版）', true, ['local/update.js'], '/api/update/state /api/update/check /api/update/install'), personal: false },
  vpnRoute: { ...feature('自用代理的直连线路检测和绕路', false, ['tools/direct-route.ps1'], '/api/route /api/route/check'), product: false },
  vpsNetwork: feature('让本机浏览器走自用 VPS 出网', false, [], '/api/vpsnet'),
  // 本机语音：听写和语音模式。识别 / 朗读模型不进安装包，第一次用时下载到数据目录；只给本机窗口用（手机、命令行令牌都拦）
  voice: feature('语音听写和语音模式（本机识别、朗读，模型按需下载）', true, ['local/voice.js', 'local/voice-worker.js', 'local/voice-packs.js', 'local/voice-unpack.js', 'local/voice-text.js', 'local/voice-qwen3.js', 'local/voice-cloud.js', 'local/public/voice.js'], '/api/voice'),
  // 回环独有的界面外壳（左栏 + 顶栏 + 配色），个人版、发行版不带；server.js 只在回环版的 index.html 里挂上
  loopShell: { ...feature('回环界面外壳', true, ['local/public/loop/loop.css','local/public/loop/loop-shell.js','local/public/loop/loop-ux.js','local/public/loop/loop-templates.js','local/public/loop/loop-media.js','local/public/loop/loop-shots.js','local/public/loop/loop-video.css','local/project-media.js','local/public/loop/loop-task.js','local/public/loop/loop-find.js','local/public/loop/loop-code.js','local/public/loop/loop-composer.js','local/public/loop/loop-pages.js','local/public/loop/loop-search.js','local/public/loop/loop-sched.js','local/public/loop/loop-tools.js','local/public/loop/loop-keys.js','local/public/loop/loop-notify.js','local/public/loop/fonts'], '/api/media'), personal: false, product: false },
  // 回环云端：设备码登录、额度、信号源；登录后看板的信号清单自动接到云端（手配过 signalFeed 的不覆盖）
  cloudSignals: { ...feature('业务信号自动成单（回环云端账号、额度和信号源）', true, ['remote/cloud-account.js'], '/flow/cloud'), personal: false, product: false, cloud: true },
  // 手机接力（第 4c 批）：扫码配对、手机看看板和改动、批准 / 中止 / 打回；经云端转发、端到端加密
  phoneRelay: { ...feature('手机接力（扫码配对，手机看改动和批单）', true, ['remote/phone-relay.js', 'remote/phone-push.js', 'remote/phone-tiers.js', 'local/phone-access.js', 'local/phone-local.js', 'local/phone-channel.js', 'local/phone-direct.js', 'local/public/loop/qr.js'], '/flow/relay'), personal: false, product: false, cloud: true },
  // 连接 GitHub：用户自己的 GitHub App 设备码登录，列授权仓库、克隆到本机并登记成项目；令牌只在本机窗口服务进程里
  githubConnect: { ...feature('连接 GitHub（设备码登录、克隆授权仓库并登记成项目）', true, ['local/github-connect.js', 'local/public/loop/loop-github.js'], '/api/github'), personal: false, product: false },
  // 回环萌宠（第 1 版）：浮窗、状态联动、动作包导入（导入的包存数据目录 control/pets）；只给本机窗口，手机页不带
  loopPet: { ...feature('回环萌宠浮窗（跟着单子和 Code 会话换状态，可导入动作包）', true, ['local/pet.js', 'local/public/loop/pet/pet-core.js', 'local/public/loop/pet/pet-zip.js', 'local/public/loop/pet/pet.js', 'local/public/loop/pet/pet.css', 'local/public/loop/pet/packs'], '/api/pet'), personal: false, product: false },
};
// gate、浏览器代理和 workbench 的路径校验同时服务多个功能。
const shared = [
  { names: ['term','desktop'], files: ['remote/gate.js','local/browser-proxy.js'] },
  { names: ['term','vpsOps'], files: ['remote/workbench.js'] },
];
function enabled(edition = process.env.VPSC_EDITION || 'personal') {
  if (!['personal','product','loop'].includes(edition)) edition = 'personal';
  return Object.fromEntries(Object.entries(table).filter(([, row]) => row[edition]).map(([key]) => [key, true]));
}
function excluded(flags) {
  return Object.entries(table).filter(([name]) => !flags[name]).flatMap(([, row]) => row.files)
    .concat(shared.filter(row => !row.names.some(name => flags[name])).flatMap(row => row.files));
}
function routeFeature(route) {
  if (route.startsWith('/api/vps/')) route = route.slice(8);
  else if (route.startsWith('/api/flow/')) route = route.slice(4);
  return Object.keys(table).find(key => table[key].routes.some(p => route === p || route.startsWith(p + '/')));
}
module.exports = { table, enabled, excluded, routeFeature, loopBrand, OFFICIAL_BASE, defaultCloudBase, checkCloudBase };
