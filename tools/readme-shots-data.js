'use strict';
// README 截图用的假数据（tools/readme-shots.js）：一个虚构的练手项目「todo-api」、几单示范、一段主控对话和一个 Code 会话，全是编的。
// 接口形状照前端读的字段给（读的地方见各段注释），没给的接口回 404，前端按「读不到」处理。
const NOW = Date.UTC(2026, 11, 11, 6, 30, 0);
const M = 60e3, ago = (ms) => NOW - ms;
const CWD = 'D:/code/todo-api';
const FEATURES = require('../remote/features.js').enabled('loop');

// ---------------------------------------------------------------- 改动（真的统一 diff：前端按 @@ 行数解析）
function filePatch(path, st, hunks) {
  const head = st === 'A' ? [`diff --git a/${path} b/${path}`, 'new file mode 100644', '--- /dev/null', `+++ b/${path}`]
    : [`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`];
  let add = 0, del = 0;
  const body = hunks.flatMap(([a, c, rows]) => {
    const old = rows.filter((r) => r[0] !== '+').length, neu = rows.filter((r) => r[0] !== '-').length;
    add += rows.filter((r) => r[0] === '+').length; del += rows.filter((r) => r[0] === '-').length;
    return [`@@ -${st === 'A' ? '0,0' : `${a},${old}`} +${c},${neu} @@`, ...rows];
  });
  return { text: [...head, ...body].join('\n'), file: { path, st, add, del, bin: false } };
}
const P = [
  filePatch('src/routes/todos.js', 'M', [[8, 8, [
    " const { paginate } = require('../lib/paginate');",
    ' ',
    " router.get('/todos', async (req, res) => {",
    '-  const items = await db.todos.findAll();',
    '-  res.json(items);',
    "+  const page = Math.max(1, Number(req.query.page) || 1);",
    "+  const size = Math.min(100, Number(req.query.size) || 20);",
    '+  const all = await db.todos.findAll({ order: [[\'createdAt\', \'DESC\']] });',
    '+  res.json(paginate(all, page, size));',
    ' });',
    ' ',
    " router.post('/todos', async (req, res) => {",
  ]]]),
  filePatch('src/lib/paginate.js', 'A', [[0, 1, [
    "+'use strict';",
    '+// 把整张列表切成一页：{ items, total, page, size }',
    '+function paginate(list, page, size) {',
    '+  const total = list.length;',
    '+  const start = (page - 1) * size;',
    '+  return { items: list.slice(start, start + size), total, page, size };',
    '+}',
    '+',
    '+module.exports = { paginate };',
  ]]]),
  filePatch('test/todos.test.js', 'M', [[30, 30, [
    " test('GET /todos 返回列表', async () => {",
    "   const r = await get('/todos');",
    '-  assert.ok(Array.isArray(r.body));',
    '+  assert.ok(Array.isArray(r.body.items));',
    '+  assert.equal(r.body.page, 1);',
    ' });',
    '+',
    "+test('GET /todos?page=2&size=5 只给第二页', async () => {",
    '+  await seed(12);',
    "+  const r = await get('/todos?page=2&size=5');",
    '+  assert.equal(r.body.items.length, 5);',
    '+  assert.equal(r.body.total, 12);',
    '+});',
  ]]]),
];
const PATCH = P.map((p) => p.text).join('\n') + '\n';
// 在跑的那单（j-r4）到这一刻已经改出来的部分：右边改动区边跑边看
const LIVE = [
  filePatch('src/lib/validate.js', 'A', [[0, 1, [
    "+'use strict';",
    '+// 创建待办的入参校验：title 必填，去掉首尾空格后 1–200 字',
    '+function checkTodo(body) {',
    "+  const title = typeof body?.title === 'string' ? body.title.trim() : '';",
    "+  if (!title) return 'title 不能为空';",
    "+  if (title.length > 200) return 'title 最多 200 字';",
    '+  return null;',
    '+}',
    '+',
    '+module.exports = { checkTodo };',
  ]]]),
  filePatch('src/routes/todos.js', 'M', [[1, 1, [
    " const { paginate } = require('../lib/paginate');",
    "+const { checkTodo } = require('../lib/validate');",
    ' ',
  ]], [22, 23, [
    " router.post('/todos', async (req, res) => {",
    '+  const bad = checkTodo(req.body);',
    '+  if (bad) return res.status(400).json({ error: bad });',
    '   const item = await db.todos.create(req.body);',
  ]]]),
];
const LIVE_PATCH = LIVE.map((p) => p.text).join('\n') + '\n';
const FILES = P.map((p) => p.file);
const SHA = 'c0ffee'.padEnd(64, '7');
// 一条逐行批注（存在浏览器本机 vpsc.flNotes.<单号>，flow.js 读）：挂在「size 写死上限」那行
const NOTE_LINE = PATCH.split('\n').findIndex((l) => l.startsWith('+  const size'));
const NOTES = { 'j-a2': [{ i: NOTE_LINE, file: 'src/routes/todos.js', line: 12, code: "  const size = Math.min(100, Number(req.query.size) || 20);", del: false, sha: SHA, text: '上限 100 改成读配置 PAGE_MAX，默认 50；size 传 0 或负数时回 400，别悄悄用 20' }] };

// ---------------------------------------------------------------- 单子
const EXEC = [{ id: 'claude', name: 'Claude Code', installed: true, loggedIn: true }, { id: 'codex', name: 'Codex', installed: true, loggedIn: true }];
const base = { node: 'local-pc', project: 'todo-api', cwd: CWD, mode: 'write', account: 'default', risk: [], chat: '', parent: '', sched: '', round: 1 };
const JOBS = [
  { ...base, id: 'j-r1', title: '把 README 的安装步骤改成 pnpm', status: 'running', executor: 'codex', model: 'gpt-5-codex', effort: 'medium', createdAt: ago(3 * M), startedAt: ago(170e3), upd: ago(5e3), progress: '正在编辑 README.md', files: 0 },
  { ...base, id: 'j-r4', title: '给创建接口加参数校验，title 不能为空', status: 'running', executor: 'claude', model: 'claude-sonnet-4-5', createdAt: ago(6 * M), startedAt: ago(5.5 * M), upd: ago(3e3), progress: '正在跑 npm test', files: 2, chat: 'c1' },
  { ...base, id: 'j-a2', title: '给 GET /todos 加分页', status: 'awaiting', executor: 'claude', model: 'claude-sonnet-4-5', createdAt: ago(20 * M), startedAt: ago(19 * M), ranAt: ago(6 * M), execMs: 780e3, settledAt: ago(5 * M), endedAt: ago(5 * M), files: 3, windowCanApprove: true, git: true, verifyOk: true, progress: '改完了，等你批准', chat: 'c1' },
  { ...base, id: 'j-p3', title: '修复删除不存在的待办返回 500', status: 'applied', executor: 'claude', createdAt: ago(2 * 60 * M), startedAt: ago(119 * M), endedAt: ago(110 * M), appliedAt: ago(100 * M), files: 1, commit: 'a1b2c3d' },
  { ...base, id: 'j-p5', title: '把日志从 console 换成 pino', status: 'applied', executor: 'codex', createdAt: ago(26 * 60 * M), startedAt: ago(26 * 60 * M - 60e3), endedAt: ago(25 * 60 * M), appliedAt: ago(24 * 60 * M), files: 4, commit: '9e8f7a6' },
];
const LOG = {
  'j-r1': '[14:27:12] 读取 README.md\n[14:27:40] 读取 package.json\n[14:28:55] 编辑 README.md',
  'j-r4': '[14:24:30] 读取 src/routes/todos.js\n[14:25:10] 编辑 src/routes/todos.js\n[14:26:02] 新建 src/lib/validate.js\n[14:29:01] 运行 npm test',
  'j-a2': '[14:11:02] 读取 src/routes/todos.js\n[14:11:30] 读取 test/todos.test.js\n[14:12:40] 编辑 src/routes/todos.js\n[14:13:15] 新建 src/lib/paginate.js\n[14:14:05] 编辑 test/todos.test.js\n[14:15:20] 运行 npm test\n[14:16:30] 验收通过：14 passing',
};
function detail(id) {
  const j = JOBS.find((x) => x.id === id); if (!j) return undefined;
  const live = j.status === 'running';
  return {
    ...j, prompt: { 'j-a2': '给 GET /todos 加分页：?page=&size=，默认 20 条，返回 total。顺手补测试。', 'j-r1': '把 README 里的安装和启动步骤从 npm 改成 pnpm，scripts 不用动。' }[id] || j.title,
    log: LOG[id] || '[13:20:01] 读取 src/routes/todos.js\n[13:24:40] 编辑 src/routes/todos.js\n[13:28:00] 验收通过',
    answer: live ? '' : id === 'j-a2' ? '加好了分页。`GET /todos?page=2&size=20` 返回 `{ items, total, page, size }`，size 最大 100。\n\n切页逻辑单独放在 `src/lib/paginate.js`，补了两条测试，`npm test` 14 条全过。' : '改好了，`npm test` 全过。',
    verify: 'npm test', verifyResult: live ? null : { code: 0, out: '14 passing' }, review: null, error: '', patchError: '', previewCut: false,
    fileList: id === 'j-a2' ? FILES : id === 'j-r4' ? LIVE.map((p) => p.file) : live ? [] : [{ path: 'src/routes/todos.js', st: 'M', add: 6, del: 2, bin: false }],
    patch: id === 'j-a2' ? PATCH : id === 'j-r4' ? LIVE_PATCH : '', sha256: id === 'j-a2' ? SHA : '', tok: { in: live ? 21300 : 48210, out: live ? 2100 : 6120, cached: 120000 }, cost: live ? 0.12 : 0.41,
    pick: { auto: true, why: '中档：改接口 + 测试' }, git: true, root: CWD, sid: '', revertFile: j.status === 'applied',
  };
}

// ---------------------------------------------------------------- 主控对话：8 轮，第 5 轮起一章
const ROUNDS = [
  ['先看看 /todos 有没有分页', ['读取 src/routes/todos.js', '读取 src/db.js'], '没有分页：`GET /todos` 一次把整张表都返回了。数据量上来会慢，建议加 `?page=&size=`。要我派一单去做吗？'],
  ['派吧，默认 20 条，返回 total', [], '已派给 Claude Code：「给 GET /todos 加分页」。它会在单独的副本里改，做完停在等你批准。'],
  ['顺便看看创建接口有没有校验', ['读取 src/routes/todos.js'], '`POST /todos` 现在什么都收，空 title 也能建出来。建议加校验：title 必填、去掉首尾空格后 1–200 字。'],
  ['也派出去', [], '已派：「给创建接口加参数校验，title 不能为空」。两单改的是同一个文件的不同函数，合并时我会先看有没有冲突。'],
  ['分页那单做完了吗', ['查看单子 j-a2'], '做完了，等你批准。改了 3 个文件：路由里读 page / size，切页逻辑放在新文件 `src/lib/paginate.js`，补了两条测试，14 条全过。\n\n有一处你可能想改：size 上限写死成 100。'],
  ['上限应该读配置吧', ['读取 src/config.js'], '对，`src/config.js` 里已经有 `PAGE_MAX` 这个键（现在没人用）。可以在那单上点那一行写批注「改成读 PAGE_MAX」，带着批注返工，不用重新派。'],
  ['好，我去批注。鉴权这周能做吗', ['读取 src/app.js', '读取 package.json'], '能做，但比前两件大：要选方案（session 还是 JWT）、加登录接口、给写接口挂中间件、补测试。建议拆三单，先做登录接口。\n\n我先列个计划给你看？'],
  ['列吧', [], '计划：\n\n1. 登录接口 `POST /login`，先用固定的测试账号；\n2. `requireAuth` 中间件，挂到 POST / PUT / DELETE；\n3. 测试：没登录写接口回 401，登录后正常。\n\n你点头我就按顺序派，一单合进去再派下一单。'],
];
function chatMsgs() {
  const out = []; let n = 0, t = ago(70 * M);
  for (const [u, tools, a] of ROUNDS) {
    out.push({ n: ++n, role: 'user', text: u, t: (t += 2 * M) });
    for (const x of tools) out.push({ n: ++n, role: 'tool', text: x, t: (t += 10e3) });
    out.push({ n: ++n, role: 'assistant', text: a, t: (t += 40e3), model: 'claude-opus-4-1' });
  }
  return out;
}
const CHAT_MSGS = chatMsgs();
const CHAP = CHAT_MSGS.filter((m) => m.role === 'user')[4].n; // 「分页那单做完了吗」起一章
const CHAT = { id: 'c1', title: '这周先把分页和鉴权做了', cwd: CWD, slot: 'default', model: 'claude-opus-4-1', master: 'claude', running: false, upd: ago(30 * M), createdAt: ago(72 * M), queue: [], queueItems: [] };

// ---------------------------------------------------------------- Code 会话：5 轮
const CODE_ROUNDS = [
  ['把错误处理收到一个中间件里', [['read', 'src/app.js'], ['create', 'src/middleware/error.js'], ['edit', 'src/app.js'], ['run', 'npm test']], '抽成了 `src/middleware/error.js`：统一回 `{ error, code }`，500 时不把堆栈带给前端。`app.js` 末尾挂上了，测试 14 条全过。', [['src/middleware/error.js', 24, 0], ['src/app.js', 2, 9]]],
  ['404 也走它', [['edit', 'src/middleware/error.js'], ['run', 'npm test']], '加了 `notFound`：没匹配上的路由回 `{ error: "没有这个接口", code: 404 }`。', [['src/middleware/error.js', 6, 0]]],
  ['日志里带上请求 id', [['read', 'src/logger.js'], ['edit', 'src/middleware/error.js']], '每个请求进来生成 `req.id`（有 `x-request-id` 就沿用），出错日志和返回体都带上它，查问题时能对上。', [['src/middleware/error.js', 5, 1], ['src/app.js', 4, 0]]],
  ['给它补测试', [['create', 'test/error.test.js'], ['run', 'npm test']], '新增 3 条：未知路由 404、抛错 500 不带堆栈、返回体里有请求 id。17 条全过。', [['test/error.test.js', 31, 0]]],
  ['把改动总结一下写进 CHANGELOG', [['edit', 'CHANGELOG.md']], '写好了，放在「未发布」下面，三条：统一错误中间件、404 也走它、错误带请求 id。', [['CHANGELOG.md', 5, 0]]],
];
function codeSession() {
  const msgs = [], turns = []; let n = 0, t = ago(80 * M);
  CODE_ROUNDS.forEach(([u, steps, a, files], i) => {
    const tn = i + 1, un = ++n, st = (t += 6 * M);
    msgs.push({ n: un, role: 'user', text: u, t: st, turnN: tn });
    msgs.push({ n: ++n, role: 'assistant', text: a, t: (t += 90e3), turnN: tn, model: 'claude-sonnet-4-5' });
    const add = files.reduce((s, f) => s + f[1], 0);
    turns.push({ n: tn, userMsgN: un, status: 'done', startedAt: st, endedAt: t,
      summary: { text: `已处理 ${steps.length} 步 · 改了 ${files.length} 个文件`, add },
      steps: steps.map(([kind, x], k) => ({ id: tn + '-' + k, kind, status: 'done', ...(kind === 'run' ? { detail: x, output: '17 passing' } : { file: x }) })),
      changedFiles: files.map(([path, ad, de]) => ({ path, add: ad, del: de })),
      stamp: { durationMs: 90e3, costUsd: 0.06, filesChanged: files.length, tok: 18000, model: 'claude-sonnet-4-5' }, canRevert: true, fork: 'exact' });
  });
  return { msgs, turns };
}
const CODE = codeSession();
const SESS = { id: 'cs-demo-errmw', title: '重构错误处理中间件', executor: 'claude', env: 'local', cwd: CWD, status: 'idle', running: false, pinned: false, upd: ago(15 * M), createdAt: ago(82 * M), hasPendingApproval: false, hasPendingQuestion: false, hasPendingPlan: false, dirMissing: false };

// ---------------------------------------------------------------- 本机节点
const PROJ = [{ id: 'todo-api', label: 'todo-api', path: CWD, verify: ['npm test'] }];
// 这台电脑上能派单的项目：示范项目 + 走查里就地加的文件夹（加完后界面会重读节点列表，看到它才算加成）
const projects = (state) => [...(state.fresh ? [] : PROJ), ...(state.added || [])];
function localNode(state) {
  return { config: { enabled: true, name: 'local-pc', concurrency: 2, autoResources: false, preventIdleSleep: true, isolation: 'off',
    executors: { claude: { bin: '' }, codex: { bin: '' }, agy: { bin: '' }, opencode: { bin: '' } }, projects: projects(state) },
  effective: { n: 2, reason: 'cap', detail: '按设置的上限', memFree: null, cpu: null }, gateway: { state: 'unconfigured' }, platform: 'win32',
  registered: true, online: true, direct: true, profileLogin: true, issues: [],
  checks: { claude: { ok: true, installed: true, loggedIn: true }, codex: { ok: true, installed: true, loggedIn: true } },
  running: state.fresh ? [] : JOBS.filter((j) => j.status === 'running').map((j) => j.id), today: state.fresh ? 0 : 3, lastSeen: ago(5e3) };
}

// ---------------------------------------------------------------- 技能与工具（三家对照表 + 目录）
const cell = (status, x = {}) => ({ status, ...x });
const TOOLS = { accounts: { claude: ['default'], codex: ['default'], agy: [] }, errors: {}, matrix: [
  { key: 'mcp:github', kind: 'mcp', name: 'github', transport: 'http', url: 'https://api.githubcopilot.com/mcp/', cells: { claude: cell('have', { check: { ok: true, toolCount: 38 } }), codex: cell('have'), agy: cell('can') } },
  { key: 'mcp:playwright', kind: 'mcp', name: 'playwright', command: 'npx', args: ['@playwright/mcp@0.0.41'], cells: { claude: cell('have', { check: { ok: true, toolCount: 21 } }), codex: cell('can'), agy: cell('can') } },
  { key: 'mcp:postgres', kind: 'mcp', name: 'postgres', command: 'npx', args: ['@modelcontextprotocol/server-postgres', 'postgres://localhost/todo'], cells: { claude: cell('off'), codex: cell('have'), agy: cell('na', { why: '反重力不支持本机命令型插件' }) } },
  { key: 'skill:api-review', kind: 'skill', name: 'api-review', dirName: 'api-review', cells: { claude: cell('have'), codex: cell('have'), agy: cell('have') } },
  { key: 'skill:changelog', kind: 'skill', name: 'changelog', dirName: 'changelog', cells: { claude: cell('have'), codex: cell('can'), agy: cell('na') } },
  { key: 'skill:test-first', kind: 'skill', name: 'test-first', dirName: 'test-first', cells: { claude: cell('have', { conflict: true }), codex: cell('have', { conflict: true }), agy: cell('can') } },
] };
// 目录（⑥b 新版：带 taxonomy 才出左侧分类和「按场景找」；形状照 remote/tools-directory.js 的 listing()）
// 不填 repo：图标用首字，截图时不去连 GitHub 取头像
const { taxonomy: TAX } = require('../remote/tools-taxonomy.js');
const ce = (id, title, description, kind, cats, channel, x = {}) => ({ id, name: id, title, description, kind, cat: cats[0], cats, channel, trust: channel === 'official' ? 'official' : 'community',
  status: 'listed', flags: [], setup: {}, scope: 'public', scores: { default: x.s || 50 }, category: TAX.find((t) => t.id === cats[0]).name, ...x });
const CAT_ITEMS = [
  ce('github', 'GitHub 仓库与 PR', '查 issue、开 PR、看 CI 结果', 'mcp', ['dev'], 'official', { transport: 'http', s: 98, top: 1, setup: { needsLogin: true } }),
  ce('context7', '查最新的库文档', '按版本取官方文档片段，写代码时少编 API', 'mcp', ['dev', 'search'], 'popular', { s: 95, top: 1 }),
  ce('playwright', '操作浏览器', '打开网页、点按钮、截图，测前端很顺手', 'mcp', ['web', 'dev'], 'official', { s: 93, top: 1 }),
  ce('frontend-design', '前端设计', '做页面时按一套设计规范出稿，少一点模板味', 'skill', ['design', 'dev'], 'official', { s: 88, top: 1 }),
  ce('test-first', '先写测试', '改代码前先补一条会失败的测试，再动手', 'skill', ['dev', 'method'], 'pro', { s: 80 }),
  ce('sentry', '看线上报错', '按项目列最近的错误和堆栈', 'mcp', ['cloud', 'dev'], 'official', { transport: 'http', s: 84, top: 1, setup: { needsLogin: true } }),
  ce('sqlite', '本机 SQLite', '查表结构、跑只读查询', 'mcp', ['data'], 'popular', { s: 70 }),
  ce('markitdown', '文档转 Markdown', 'PDF、Word、PPT 转成文字再交给 AI', 'mcp', ['docs'], 'official', { s: 86, top: 1 }),
  ce('changelog', '写更新日志', '按提交记录整理成给人看的更新说明', 'skill', ['write', 'dev'], 'pro', { s: 66 }),
  ce('figma', '读 Figma 设计稿', '按设计稿的尺寸和颜色写页面', 'mcp', ['design'], 'official', { transport: 'http', s: 82, setup: { needsLogin: true } }),
];
function catalog(q) {
  const side = (e) => e.trust;
  // 左栏各类的条数照真目录的量级给（只摆了十来条卡片，按卡片数会一排 0，看着像空目录）
  const N = { dev: [16, 31], web: [9, 18], search: [11, 14], docs: [8, 15], data: [10, 17], work: [12, 9], design: [6, 11], cloud: [14, 12], media: [5, 13], think: [3, 9], write: [4, 12], method: [2, 10], finance: [4, 3], maps: [3, 2], misc: [6, 15] };
  const split = ([o, c]) => ({ mcp: { official: Math.ceil(o * 0.7), community: Math.ceil(c * 0.6) }, skill: { official: Math.floor(o * 0.3), community: Math.floor(c * 0.4) }, set: { official: 0, community: 0 } });
  const counts = Object.fromEntries(TAX.map((c) => [c.id, split(N[c.id] || [0, 0])]));
  const countsAll = split([82, 158]); // 一条能挂几类，「全部」比各类相加少
  const top = q.get('top') === '1', cats = (q.get('cat') || '').split(',').filter(Boolean), kind = q.get('kind'), sd = q.get('side'), text = (q.get('q') || '').trim().toLowerCase();
  const items = CAT_ITEMS.filter((e) => (!top || e.top) && (!cats.length || cats.some((c) => e.cats.includes(c))) && (!kind || kind === 'all' || kind === e.kind) && (!sd || sd === side(e))
    && (!text || [e.id, e.title, e.description].some((v) => v.toLowerCase().includes(text)))).sort((a, b) => b.scores.default - a.scores.default);
  return { notice: '', items, total: items.length, offset: 0, counts, countsAll, taxonomy: TAX, updatedAt: NOW - 3 * 36e5, scanPending: 0 };
}

function initial() { return { fresh: true, log: [] }; }

// 第 4a 批 ④ 设置页「云端账号」卡片：out 没登录 / pending 等网页确认 / in 已登录 / expired 网页上让它退出了
const CLOUD = 'https://loop.dogclass.cn';
function cloudView(cs) {
  const v = { base: CLOUD, defaultBase: CLOUD, custom: false, loggedIn: false, email: '', at: null, login: null, note: '', quota: null, manualFeed: false };
  if (cs.mode === 'pending') v.login = { userCode: 'ABCD-EFGH', verifyUrl: CLOUD + '/account?code=ABCD-EFGH', expiresAt: NOW + 6e5, error: '' };
  if (cs.mode === 'expired') v.note = '这台电脑的云端登录已失效（可能在网页上让它退出了），重新点「登录云端」';
  if (cs.mode === 'in') Object.assign(v, { loggedIn: true, email: 'me@example.com', note: '已登录回环云端',
    space: { id: 'sp1', name: '我的空间', role: 'owner', paused: false, quota: { month: '2026-12', used: 200, limit: 200, held: 3, resetAt: NOW + 864e5 } },
    sources: [{ id: 'src1', name: 'shop', ingestUrl: CLOUD + '/in/src1', problems: 4, lastAt: NOW }] });
  return v;
}
function route(state, method, p, q, body) {
  const jobs = state.fresh ? [] : JOBS;
  const flow = p.startsWith('/api/vps/flow/') ? p.slice('/api/vps/flow/'.length) : null;
  if (p === '/api/features') return FEATURES;
  if (p === '/api/state') return { edition: 'loop', loggedIn: true, control: 'local', connectionRevision: 1, workDir: '~', tunnel: { state: 'up', ready: true, hasError: false, rtt: 3, hist: [] }, stream: { available: false }, route: {} };
  if (p === '/api/connection') return { tunnelError: '', serverLabel: '本机' };
  if (p === '/api/update/state') return { enabled: false, current: '1.2.30', available: false, dl: { state: 'idle' }, checkedAt: 0 };
  if (p === '/api/hello') return { app: 'vps-console', edition: 'loop', version: '1.2.30' };
  if (p === '/api/notify') return {};
  if (p === '/api/agy-flow') return { linked: false };
  if (p === '/api/local-node' && method === 'POST' && body && body.action === 'add-project') {
    state.addedPath = body.path; state.added = [...(state.added || []).filter((x) => x.id !== 'motor'), { id: 'motor', label: 'motor', path: body.path }];
    return { config: localNode(state).config, added: 'motor' };
  }
  if (p === '/api/local-node' && method === 'POST' && body && ['allow-verify', 'approve'].includes(body.action)) {
    (state.nodeActs = state.nodeActs || []).push(body.action === 'approve' ? 'approve:' + body.start.id : 'allow:' + body.project + ':' + body.cmds.join('|'));
    return body.action === 'approve' ? { ok: true } : localNode(state);
  }
  if (p === '/api/local-node') return method === 'POST' && body && body.action === 'gateway' ? { state: 'unconfigured' } : localNode(state);
  // 需求单看板（board.js 读 list）：示范项目没建需求单
  if (p === '/api/vps/board/tickets' && method === 'GET') return { list: [] };
  // 账号列表（形状照 remote/ai.js 的 list()；opencode 回的是自带 Key 的三家，照 ai.js 的 providerCards）
  if (p === '/api/vps/ai/accounts' && method === 'GET') {
    const tool = q.get('tool');
    if (tool === 'opencode') return { providers: [
      { provider: 'deepseek', loggedIn: true, defaultModel: 'deepseek/deepseek-flash', models: ['deepseek/deepseek-flash'], balance: null },
      { provider: 'zhipuai', loggedIn: false, defaultModel: 'zhipuai/glm-5.3-flash', models: ['zhipuai/glm-5.3-flash', 'zhipuai/glm-5.3'], balance: null },
      { provider: 'moonshotai-cn', loggedIn: false, defaultModel: 'moonshotai-cn/kimi-k3', models: ['moonshotai-cn/kimi-k3'], balance: null }] };
    const on = EXEC.some((e) => e.id === tool);
    return { tool, installed: on, current: 'default', accounts: on ? [{ slot: 'default', dir: '~', added: ago(30 * 864e5), loggedIn: true, email: null, plan: tool === 'codex' ? 'plus' : null, current: true }] : [] };
  }
  // 额度（loop-pages.js 的 wins() 换算）：Codex 回 five_hour / weekly 的已用百分比，Claude 走 /usage 回 utilization
  if (p === '/api/vps/ai/quota' && method === 'GET') return { at: NOW, data: { plan: 'plus', five_hour: { percent: 22, resetsAt: NOW + 160 * M }, weekly: { percent: 41, resetsAt: NOW + 3 * 864e5 } } };
  if (p === '/api/vps/usage' && method === 'GET') return { at: NOW, data: { five_hour: { utilization: 18, resets_at: new Date(NOW + 130 * M).toISOString() }, seven_day: { utilization: 35, resets_at: new Date(NOW + 4 * 864e5).toISOString() } } };
  if (flow === null) return undefined;
  if (flow === 'cloud') {
    const cs = state.cloud || (state.cloud = { mode: 'out', posts: [] });
    if (method !== 'POST') return cloudView(cs);
    cs.posts.push(body.action);
    if (body.action === 'login') cs.mode = 'pending';
    if (body.action === 'logout') cs.mode = 'out';
    if (body.action === 'source-rotate') return { key: 'lsk_rotated_demo_key', ingestUrl: CLOUD + '/in/' + body.id };
    return cloudView(cs);
  }
  if (flow === 'relay') {
    // M1 ④ 起扫码不用先登录云端：没登录时点「用手机扫码」，电脑自己领一个只能用手机中转的设备身份（这里记成 rs.device）。
    // 回的字段照 remote/phone-relay.js 的 status()：没有身份时配对数、在线数都是 0；带 live=1 才附手机名单；pushOn 是「手机提醒」开关（默认开）
    const rs = state.relay || (state.relay = { loggedIn: false, phones: [], posts: [] });
    const ready = () => rs.loggedIn || Boolean(rs.device);
    if (method === 'POST') {
      rs.posts.push(body.action + (body.id ? ':' + body.id : '') + (body.action === 'push' ? ':' + (body.on ? 'on' : 'off') : ''));
      if (body.action === 'pair') {
        if (!rs.loggedIn) rs.device = true;
        rs.pairs = (rs.pairs || 0) + 1; rs.pairId = 'rp_demoqrcode' + String(rs.pairs).padStart(2, '0'); // 每次配对一个新编号，扫上的手机就用这个编号
        return { url: CLOUD + '/m#' + rs.pairId + '.' + 'c'.repeat(43) + '.' + 'k'.repeat(43), expiresAt: NOW + 3e5, pairId: rs.pairId };
      }
      if (body.action === 'revoke') { rs.phones = rs.phones.filter((x) => x.id !== body.id); return { ok: true }; }
      if (body.action === 'push') { rs.pushOn = body.on === true; return { pushOn: rs.pushOn }; }
    }
    const phones = ready() ? rs.phones : [];
    return { loggedIn: rs.loggedIn, paired: phones.length, connected: phones.length > 0, online: phones.filter((x) => x.online).length, pushOn: rs.pushOn !== false, error: '', pending: false,
      ...(q && q.get('live') === '1' && { phones }) };
  }
  switch (flow) {
    case 'status': return { localExec: false, defaultNode: 'local-pc', isolation: { ok: true, nodeOnly: true }, executors: EXEC, retries: 1, chatAuto: true, patrolEnabled: false, cooling: [], verify: {}, jobs };
    case 'job': return detail(q.get('id'));
    case 'nodes': return { list: [{ name: 'local-pc', online: true, platform: 'win32', version: '1.2.30', lastSeen: ago(10e3), running: jobs.filter((j) => j.status === 'running').length, queued: 0, concurrency: 2, requiresApproval: true, issues: [], executors: [{ id: 'claude' }, { id: 'codex' }], projects: projects(state) }] };
    case 'summary': {
      const aw = jobs.filter((j) => j.status === 'awaiting'), live = jobs.filter((j) => j.status === 'running');
      return { needs: aw.map((j) => ({ kind: 'approve', id: j.id, title: j.title, executor: j.executor, why: '等你看改动', at: j.endedAt })), recent: [], live: live.length, awaiting: aw.length, scheds: 0,
        executors: EXEC.map((e) => ({ ...e, running: live.filter((j) => j.executor === e.id).length, awaiting: aw.filter((j) => j.executor === e.id).length })),
        items: live.map((j) => ({ id: j.id, title: j.title, status: j.status, executor: j.executor, progress: j.progress })) };
    }
    case 'link': return { local: true, slots: [{ slot: 'default', linked: true }], note: '' };
    case 'autopick': return { tiers: {}, overrides: {}, sensitive: [], quotaLow: 0.2 };
    case 'schedules': return { list: [], wakes: [], max: 20, minEvery: 300000 };
    case 'usage': return { weeks: [] };
    case 'audit': case 'templates': case 'pipes': case 'runs': case 'chat-cmds': return { list: [] };
    case 'verify-suggest': return { list: [{ cmd: 'npm test', why: 'package.json 里有 test' }] };
    case 'masters': return { list: [{ id: 'claude', available: true }, { id: 'agy', available: false }] };
    case 'config': return { textModel: 'off' };
    // 下一单用哪个号（remote/flow.js：accounts.select 的结果 + 挑号开关）
    case 'account-rank': return { slot: 'default', reason: '只有一个号', on: false, current: 'default' };
    // 模型清单（app.js modelList 读 list：id / name / desc / efforts）；Claude 的 CLI 不报清单，给空
    case 'models': return { at: NOW, error: '', list: q.get('tool') === 'codex' ? [
      { id: 'gpt-5-codex', name: 'gpt-5-codex', desc: '写代码用，默认', efforts: ['low', 'medium', 'high'] },
      { id: 'gpt-5', name: 'gpt-5', desc: '通用', efforts: ['minimal', 'low', 'medium', 'high'] }] : [] };
    // 网关（gateway.js gwLoopPanel 读 caps）：没配转发，每单上限都用默认
    case 'gateway': return { state: 'unconfigured', caps: { amount: { light: null, mid: null, heavy: null }, tokens: { light: null, mid: null, heavy: null, defaults: {} } } };
    case 'acct-pick': return { codex: { on: true, current: 'default' }, claude: { on: false, current: 'default' }, agy: { on: false, current: 'default' } };
    case 'chats': return { list: state.fresh ? [] : [CHAT] };
    case 'chat': { const after = Number(q.get('after')) || 0; return { ...CHAT, terminal: false, queueHold: false, cost: 0.12, ctx: 42000, ctxMax: 200000, msgs: CHAT_MSGS.filter((m) => m.n > after) }; }
    case 'code/sessions': return { list: state.fresh ? [] : [SESS] };
    case 'code/session': return { ...SESS, refDirs: [], slot: 'default', pick: '', model: 'claude-sonnet-4-5', effort: '', permMode: 'ask', isGit: true, canRevert: true, terminal: false, cost: 0.31, queue: [], todos: [], activity: null, init: null,
      pendingApproval: null, pendingQuestion: null, pendingPlan: null, context: { used: 38000, max: 200000 }, hasMoreMsgs: false, totalMsgs: CODE.msgs.length, backgroundTasks: [], turns: CODE.turns, msgs: CODE.msgs };
    case 'code/caps': return { executors: [{ id: 'claude', name: 'Claude Code', protocol: 'claude-stream', available: true, terminal: true, permModes: { ask: { supported: true }, 'auto-edit': { supported: true }, auto: { supported: true }, plan: { supported: true } } }], permModes: ['ask', 'auto-edit', 'auto', 'plan'] };
    case 'code/envs': return { list: [{ id: 'local', kind: 'local', name: '本机', online: true, supported: true, platform: 'win32' }], hasRemoteNodes: false };
    case 'tools': return { ...TOOLS, node: q.get('node') || 'vps' }; // 回包带上是哪台电脑的表，页面要核对
    case 'tools/catalog': return catalog(q);
    case 'tools/catalog/policy': return { rules: [] };
    case 'tools/catalog/changes': case 'tools/catalog/overrides': return [];
    case 'tools/nominations': return q.get('count') === '1' ? { mine: 0, review: 0, reports: 0 } : [];
    case 'tools/catalog/icons': return { v: '1', icons: {} };
    case 'code/commands': return { executor: 'claude', commands: [], termCommands: [] };
    default: return undefined;
  }
}

// ---------------------------------------------------------------- 截哪几张、怎么摆
// 每张图前重开页面：先写好浏览器本机存储（模式、打开哪单、批注、章节），再等界面出来
async function open(c, ls, ready) {
  await c.run((kv) => { localStorage.clear(); localStorage.setItem('vpsc-theme', 'light'); for (const [k, v] of Object.entries(kv)) localStorage.setItem(k, v); }, ls);
  await c.cdp.send('Page.reload', { ignoreCache: true });
  await c.until(() => !document.body.hidden && document.querySelector('#page-lp.on'), '回环界面出来');
  if (ready) await c.until(ready, '这一屏的内容出来');
  await c.wait(600);
}
const flowLs = (x = {}) => ({ 'lp.appMode': 'flow', ...x });
const key = (c, k, mods = 0) => c.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', modifiers: mods, ...k }).then(() => c.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', modifiers: mods, ...k }));
const hero = [];

const SHOTS = [
  { name: 'onboard', async go(c) {
    c.state.fresh = true;
    await open(c, flowLs({ 'lp.mode': 'new' }), () => document.querySelector('.lp-ob li'));
    await c.run(() => { const t = document.getElementById('lp-input'); t.value = '给 GET /todos 加分页：?page=&size=，默认 20 条，返回 total。顺手补测试。'; t.dispatchEvent(new Event('input', { bubbles: true })); });
    await c.shot('onboard');
    c.state.fresh = false;
    await c.wait(16000); // 清单 15 秒内不重读节点：等过去再截一帧「项目选好了」的动图头
    hero.push({ png: await c.shot('', 0.6), ms: 1600 });
  } },
  { name: 'running', async go(c) {
    c.state.fresh = false;
    await open(c, flowLs({ 'lp.mode': 'task', 'lp.job': 'j-r4' }), () => document.querySelector('#lp-pad .lp-change [data-lpt="ws"]'));
    // 这张看的是「几单并排跑」：收起右边改动区，让进度和左栏几单都宽松地摆开（输入框也不挤折行）
    await c.run(() => document.querySelector('#lp-pad .lp-change [data-lpt="ws"]').click());
    await c.until(() => document.querySelector('#lp-pad .lp-change [data-lpt="ws"][aria-expanded="false"]'), '改动区收起');
    await c.wait(300);
    await c.shot('running'); hero.push({ png: await c.shot('', 0.6), ms: 1400 });
  } },
  { name: 'review', async go(c) {
    c.state.fresh = false;
    await open(c, flowLs({ 'lp.mode': 'task', 'lp.job': 'j-a2' }), () => document.querySelector('.fl-diff, .jv-diff, [class*="diff"]'));
    // 批准条在回复末尾，第一屏放不下：把对话滚到底，让「批准并合并」露出来
    await c.until(() => document.querySelector('.lp-change [data-a="approve"]'), '批准按钮');
    await c.run(() => { const p = document.getElementById('lp-pad'); p.scrollTop = p.scrollHeight; });
    await c.shot('review'); hero.push({ png: await c.shot('', 0.6), ms: 1800 });
  } },
  { name: 'annotate', async go(c) {
    c.state.fresh = false;
    await open(c, flowLs({ 'lp.mode': 'task', 'lp.job': 'j-a2', 'vpsc.flNotes.j-a2': JSON.stringify(NOTES['j-a2']) }), () => document.querySelector('.fl-note'));
    // 右边改动区把批注那行滚到中间（上面是「已写 1 条 · 带着批注返工」）；左边对话和上一张一样滚到底，露出批准条
    await c.run(() => { document.querySelector('.fl-note').scrollIntoView({ block: 'center' }); const p = document.getElementById('lp-pad'); p.scrollTop = p.scrollHeight; });
    await c.shot('annotate'); hero.push({ png: await c.shot('', 0.6), ms: 2200 });
  } },
  { name: 'chat-rail', async go(c) {
    c.state.fresh = false;
    await open(c, flowLs({ 'lp.mode': 'chat', 'lp.chat': 'c1', 'lp.meta': JSON.stringify({ c1: { ch: [CHAP] } }) }), () => document.querySelector('.lp-rail .lp-tick'));
    const at = await c.run(() => { const t = document.querySelectorAll('.lp-rail .lp-tick')[4].getBoundingClientRect(); return { x: t.x + t.width / 2, y: t.y + t.height / 2 }; });
    await c.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: at.x, y: at.y });
    await c.shot('chat-rail');
  } },
  { name: 'find', async go(c) {
    c.state.fresh = false;
    await open(c, flowLs({ 'lp.mode': 'chat', 'lp.chat': 'c1' }), () => document.querySelectorAll('#lp-pad .lp-ask').length > 4);
    await c.run(() => document.getElementById('lp-pad').focus());
    await key(c, { key: 'f', code: 'KeyF', windowsVirtualKeyCode: 70 }, 2);
    await c.until(() => document.querySelector('.lp-find input') === document.activeElement, '查找条出来');
    await c.cdp.send('Input.insertText', { text: '分页' });
    await c.wait(400);
    await key(c, { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await key(c, { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await c.shot('find');
  } },
  { name: 'code', async go(c) {
    c.state.fresh = false;
    await open(c, { 'lp.appMode': 'code', 'lp.codeSess': SESS.id, 'lp.codeGuide': '1' }, () => document.querySelector('#cm-pad .lp-msg'));
    console.log('    Code 会话：', await c.run(() => ({ asks: document.querySelectorAll('#cm-pad .lp-ask.lp-msg[data-n]').length, ticks: document.querySelectorAll('.lp-rail .lp-tick').length })));
    // 打开时离底还差一截（最后一张改动卡片被输入框压住一半）：滚到底，最后一轮整张露出来
    await c.run(() => { const p = document.getElementById('cm-pad'); p.scrollTop = p.scrollHeight; });
    await c.wait(300);
    // 动图最后一帧接 Code 会话：「两种用法一个窗口」
    await c.shot('code'); hero.push({ png: await c.shot('', 0.6), ms: 2000 });
  } },
  { name: 'tools', async go(c) {
    c.state.fresh = false;
    await open(c, flowLs({ 'lp.mode': 'new' }));
    await c.run(() => window.LPT.showPage('tools'));
    // 点「按场景找」里的「写代码」：一次列出写代码、设计两类，已装的标「已装」
    await c.until(() => document.querySelector('.lptl-scn [data-v="scn:code"]') && document.querySelector('.lptl-grid .lptl-row:not(.lptl-hd)'), '目录和对照表读出来');
    await c.run(() => document.querySelector('.lptl-scn [data-v="scn:code"]').click());
    await c.until(() => document.querySelector('.lptl-scn [data-v="scn:code"][aria-pressed="true"]') && document.querySelectorAll('.lptl-cm2 .lptl-card').length > 3, '「写代码」这一场景列出来');
    await c.wait(600);
    await c.shot('tools');
  } },
  { name: 'settings', async go(c) {
    c.state.fresh = false;
    await open(c, flowLs({ 'lp.mode': 'new' }));
    await c.run(() => window.go('settings'));
    await c.until(() => document.querySelector('.lps-awake'), '防休眠那一行');
    await c.run(() => document.querySelector('.lps-awake').scrollIntoView({ block: 'center' }));
    console.log('    防休眠：', await c.run(() => document.querySelector('.lps-awake').innerText.replace(/s+/g, ' ')));
    await c.shot('settings');
  } },
  { name: 'hero', async go(c) {
    if (hero.length < 2) return;
    const fs = require('fs'), path = require('path');
    const buf = c.apng(hero);
    fs.writeFileSync(path.join(c.OUT, 'hero.png'), buf);
    console.log(`  hero.png  ${(buf.length / 1024).toFixed(0)} KB（${hero.length} 帧）`);
  } },
];

// ---------------------------------------------------------------- 走查（--walk）：验收里要在浏览器里点一遍的，逐条断言
const ctrlF = (c) => key(c, { key: 'f', code: 'KeyF', windowsVirtualKeyCode: 70 }, 2);
const enter = (c) => key(c, { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
const esc = (c) => key(c, { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
async function findType(c, text) {
  await ctrlF(c);
  await c.until(() => document.querySelector('.lp-find input') === document.activeElement, '查找条出来');
  await c.run(() => { const i = document.querySelector('.lp-find input'); i.value = ''; });
  await c.cdp.send('Input.insertText', { text });
  await c.wait(400);
}
// 设置页的云端账号、手机接力收在「高级」折叠里（默认收起）：像用户那样点开，等它记住「开着」再往下走（免得重画又收回去）
async function openAdv(c) {
  await c.until(() => document.querySelector('#lps-adv > summary'), '设置页的「高级」折叠');
  await c.run(() => { const d = document.getElementById('lps-adv'); if (!d.open) d.querySelector('summary').click(); });
  await c.until(() => document.getElementById('lps-adv')?.open && localStorage.getItem('lp.setAdv') === '1', '点开「高级」');
}
const WALK = [
  ['设置页云端账号：收在「高级」里、默认收起；没登录写明用电脑和手机扫码都不用登录、要自动接收业务消息再登录；点登录出登录码并打开网页；网页确认后自动接上，显示邮箱、额度、信号源；换密钥只给一次；失效后提示重新登录', async (c) => {
    c.state.cloud = { mode: 'out', posts: [] };
    await open(c, flowLs({ 'lp.mode': 'new' })); // 从没开过「高级」的干净状态看起
    await c.run(() => { window.__opened = []; window.open = (u) => { window.__opened.push(u); return null; }; window.go('settings'); });
    await c.until(() => document.querySelector('#lps-adv > summary'), '设置页的「高级」折叠');
    const adv = await c.run(() => ({ open: document.getElementById('lps-adv').open, sum: document.querySelector('#lps-adv > summary').innerText }));
    if (adv.open || !adv.sum.includes('云端账号与手机接力')) throw new Error('「高级」该默认收起、标题里写着云端账号与手机接力：' + JSON.stringify(adv));
    await openAdv(c);
    await c.until(() => document.querySelector('#lps-cloud [data-lps="cloud-login"]'), '没登录：「登录云端」按钮');
    const card = () => c.run(() => document.getElementById('lps-cloud').innerText);
    let t = await card();
    for (const want of ['用手机扫码，都不用登录云端', '需要自动接收业务消息时，再登录云端'])
      if (!t.includes(want)) throw new Error('没登录时缺「' + want + '」：' + t.slice(0, 200));
    if (!(await c.run(() => document.querySelector('#lps-cloud-adv summary')?.textContent === '高级'))) throw new Error('云端地址的「高级」折叠不见了');
    await c.run(() => document.querySelector('[data-lps="cloud-login"]').click());
    await c.until(() => document.querySelector('#lps-cloud .lps-ucode')?.textContent === 'ABCD-EFGH', '显示登录码');
    const opened = await c.run(() => window.__opened[0] || '');
    if (!opened.endsWith('/account?code=ABCD-EFGH')) throw new Error('没打开云端登录页：' + opened);
    c.state.cloud.mode = 'in'; // 网页上点了确认；卡片每 3 秒看一眼
    await c.until(() => document.querySelector('#lps-cloud [data-lps="cloud-logout"]'), '自动接上：出现「退出云端」', 10000);
    t = await card();
    for (const want of ['me@example.com', '我的空间', '本月额度已用完，3 条留在云端，额度恢复后再同步', 'shop', 'https://loop.dogclass.cn/in/src1', '看板的信号清单已接到云端'])
      if (!t.includes(want)) throw new Error('登录后缺「' + want + '」：' + t.slice(0, 200));
    if (/lsk_/.test(t)) throw new Error('没换密钥就显示了密钥');
    await c.run(() => document.querySelector('[data-lps="cloud-rotate"][data-i="src1"]').click());
    await c.until(() => document.querySelector('#dlg[open], dialog[open]'), '换密钥先确认');
    await c.run(() => document.getElementById('dlg-ok').click());
    await c.until(() => document.querySelector('#lps-cloud .lps-key'), '新密钥显示一次');
    if (!(await card()).includes('lsk_rotated_demo_key')) throw new Error('新密钥没显示');
    await c.run(() => document.querySelector('[data-lps="cloud-keyok"]').click());
    await c.until(() => !document.querySelector('#lps-cloud .lps-key'), '点「我存好了」收起密钥');
    c.state.cloud.mode = 'expired'; // 网页上让这台电脑退出了
    await c.run(() => document.querySelector('[data-lps="cloud-refresh"]').click());
    await c.until(() => document.querySelector('#lps-cloud [data-lps="cloud-login"]'), '失效：回到「登录云端」');
    if (!(await card()).includes('云端登录已失效')) throw new Error('失效没说');
    if (c.state.cloud.posts.join() !== 'login,source-rotate') throw new Error('多发了操作：' + c.state.cloud.posts.join());
  }],
  ['设置页手机接力：没登录云端也能点「用手机扫码」，弹二维码带倒计时，手机扫上自动关掉、列表多一行；「手机提醒」能关能开；之后登录云端，配好的手机还在、照样能再配一台；吊销先确认', async (c) => {
    c.state.relay = { loggedIn: false, phones: [], posts: [] }; c.state.cloud = { mode: 'out', posts: [] };
    await c.run(() => { window.open = () => null; window.go('settings'); });
    await openAdv(c);
    const card = () => c.run(() => document.getElementById('lps-relay')?.innerText || '');
    const has = async (when, wants) => { const t = await card(); for (const want of wants) if (!t.includes(want)) throw new Error(when + '缺「' + want + '」：' + t.slice(0, 240)); };
    // 点「用手机扫码」→ 二维码 + 倒计时 → 手机扫上（名单里多出这次配对编号的那台）→ 弹窗自己关、列表多一行
    const pairOnce = async (phone) => {
      await c.run(() => document.querySelector('#lps-relay [data-lps="relay-pair"]').click());
      await c.until(() => document.querySelector('#lp-qr[open] .lp-qr-img svg path'), '弹出二维码');
      const left = await c.run(() => document.getElementById('lp-qr-left').textContent);
      if (!/^还有 [45]:\d\d 过期$/.test(left)) throw new Error('倒计时不对：' + left);
      c.state.relay.phones.push({ id: c.state.relay.pairId, at: NOW, exp: NOW + 30 * 864e5, seenAt: NOW, online: true, known: true, ...phone });
      await c.until(() => !document.querySelector('#lp-qr[open]'), '手机扫上后弹窗自动关掉', 8000);
      for (let i = 0; !(await card()).includes(phone.name); i++) { if (i > 50) throw new Error('等不到：列表多一行「' + phone.name + '」'); await c.wait(100); }
    };
    // ① 没登录云端：不再只写一句「先登录」，直接能配对
    await c.until(() => document.querySelector('#lps-cloud [data-lps="cloud-login"]') && document.querySelector('#lps-relay [data-lps="relay-pair"]')?.textContent === '用手机扫码', '没登录云端也给「用手机扫码」');
    await has('没登录时', ['还没配对手机', '已配对的手机（0 / 3）', '还没有手机', '全程加密', '有风险的单还是要回电脑上批']);
    if ((await card()).includes('先登录')) throw new Error('没登录还在要求先登录云端');
    await pairOnce({ name: '安卓手机' });
    await has('没登录配上后', ['已连上云端 · 1 台手机在线', '已配对的手机（1 / 3）', '安卓手机']);
    if (c.state.cloud.posts.length || !(await c.run(() => Boolean(document.querySelector('#lps-cloud [data-lps="cloud-login"]'))))) throw new Error('配对手机不该动云端账号：' + c.state.cloud.posts.join());
    // ② 手机提醒：默认开，关了再开，每次都发到电脑上
    const pushIs = async (on, what) => { // 开关停在这个位置，且已经不在「正在保存」
      for (let i = 0; ; i++) {
        const b = await c.run(() => { const x = document.querySelector('#lps-relay [data-lps-change="phone-push"]'); return x ? { on: x.checked, busy: x.disabled } : null; });
        if (b && b.on === on && !b.busy) return;
        if (i > 50) throw new Error('等不到：' + what + '（' + JSON.stringify(b) + '）');
        await c.wait(100);
      }
    };
    const flip = () => c.run(() => document.querySelector('#lps-relay [data-lps-change="phone-push"]').click());
    await pushIs(true, '「手机提醒」默认开着'); await has('手机提醒', ['只发送类别和数量']);
    await flip(); await pushIs(false, '「手机提醒」关掉');
    if (c.state.relay.pushOn !== false) throw new Error('关掉手机提醒没发到电脑上');
    await flip(); await pushIs(true, '「手机提醒」再打开');
    if (c.state.relay.pushOn !== true) throw new Error('再打开手机提醒没发到电脑上');
    // ③ 手机离线一阵子后再登录云端：配好的手机不用重扫，卡片跟着刷新
    Object.assign(c.state.relay.phones[0], { online: false, seenAt: NOW - 2 * 36e5 });
    await c.run(() => document.querySelector('[data-lps="cloud-login"]').click());
    await c.until(() => document.querySelector('#lps-cloud .lps-ucode'), '云端登录码');
    c.state.cloud.mode = 'in'; c.state.relay.loggedIn = true;
    await c.until(() => document.querySelector('#lps-cloud [data-lps="cloud-logout"]') && document.getElementById('lps-relay').innerText.includes('手机都不在线'), '登上云端后手机接力卡片跟着刷新', 10000);
    await has('登录云端后', ['已连上云端 · 手机都不在线', '已配对的手机（1 / 3）', '安卓手机', '2 小时前在线过']);
    await pairOnce({ name: 'iPhone' });
    await has('登录后再配一台', ['已连上云端 · 1 台手机在线', '已配对的手机（2 / 3）', '安卓手机', 'iPhone']);
    // ④ 吊销先确认，点了确认才发
    const gone = c.state.relay.phones[0].id;
    await c.run((id) => document.querySelector(`[data-lps="relay-revoke"][data-i="${id}"]`).click(), gone);
    await c.until(() => document.querySelector('#dlg[open]'), '吊销先确认');
    const ask = await c.run(() => document.getElementById('dlg-title').textContent);
    if (!ask.includes('吊销「安卓手机」') || c.state.relay.posts.some((x) => x.startsWith('revoke'))) throw new Error('吊销没先问清楚：' + ask + '｜' + c.state.relay.posts.join());
    await c.run(() => document.getElementById('dlg-ok').click());
    await c.until(() => !document.getElementById('lps-relay').innerText.includes('安卓手机'), '吊销后那一行没了');
    await has('吊销后', ['已配对的手机（1 / 3）', 'iPhone']);
    const want = 'pair,push:off,push:on,pair,revoke:' + gone;
    if (c.state.relay.posts.join() !== want) throw new Error('发的操作不对：' + c.state.relay.posts.join() + '（应当是 ' + want + '）');
  }],
  ['上手清单：点「不用了」收起，设置页「重新显示」后再出来', async (c) => {
    c.state.fresh = true;
    await open(c, flowLs({ 'lp.mode': 'new' }), () => document.querySelector('.lp-ob li'));
    await c.run(() => document.querySelector('[data-lpt="ob-off"]').click());
    await c.until(() => !document.querySelector('.lp-ob'), '清单收起');
    await c.run(() => { window.go('settings'); });
    await c.until(() => document.querySelector('[data-lps="ob-reset"]'), '设置页的「重新显示上手清单」');
    await c.run(() => document.querySelector('[data-lps="ob-reset"]').click());
    await c.run(() => window.LPT.openNew());
    await c.until(() => document.querySelector('.lp-ob li'), '清单重新出来');
    c.state.fresh = false;
  }],
  ['主控对话 Ctrl+F：计数、上下绕回、折起来的步骤里也找得到并自动展开、Esc 关掉', async (c) => {
    await open(c, flowLs({ 'lp.mode': 'chat', 'lp.chat': 'c1' }), () => document.querySelectorAll('#lp-pad .lp-ask').length > 4);
    await c.run(() => document.getElementById('lp-pad').focus());
    await findType(c, '读取 src/db.js');
    const n = await c.run(() => document.querySelector('.lp-find-n').textContent);
    if (n !== '1 / 1') throw new Error('折叠步骤里的命中计数：' + n);
    await enter(c); await c.wait(300);
    const open1 = await c.run(() => { const r = CSS.highlights.get('lp-find-cur'); const g = r && [...r][0]; const d = g && g.startContainer.parentElement.closest('details'); return d ? d.open : 'no-details'; });
    if (open1 !== true && open1 !== 'no-details') throw new Error('命中所在的折叠块没展开');
    await findType(c, '分页');
    const a = await c.run(() => document.querySelector('.lp-find-n').textContent);
    await key(c, { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }, 8); // Shift+Enter：从第 1 处往上绕到最后一处
    const b = await c.run(() => document.querySelector('.lp-find-n').textContent);
    if (!/^1 \/ \d+$/.test(a) || b.split(' / ')[0] !== b.split(' / ')[1]) throw new Error(`绕回不对：${a} → ${b}`);
    await findType(c, '(x)*');
    if ((await c.run(() => document.querySelector('.lp-find-n').textContent)) !== '没找到') throw new Error('正则符号没按原样找');
    await esc(c);
    await c.until(() => !document.querySelector('.lp-find') && !CSS.highlights.has('lp-find'), 'Esc 关掉查找条并清掉高亮');
  }],
  ['跳点器：点刻度跳到那一轮；窗口变窄收起', async (c) => {
    await open(c, flowLs({ 'lp.mode': 'chat', 'lp.chat': 'c1' }), () => document.querySelector('.lp-rail .lp-tick'));
    await c.run(() => document.querySelectorAll('.lp-rail .lp-tick')[0].click());
    await c.wait(300);
    const top = await c.run(() => { const p = document.getElementById('lp-pad'), a = p.querySelector('.lp-ask.lp-msg[data-n]'); return Math.round(a.getBoundingClientRect().top - p.getBoundingClientRect().top); });
    if (top < 0 || top > 60) throw new Error('第 1 轮没跳到顶上：' + top);
    await c.cdp.send('Emulation.setDeviceMetricsOverride', { width: 700, height: 800, deviceScaleFactor: 1, mobile: false });
    await c.until(() => !document.querySelector('.lp-rail'), '窄窗口收起跳点器');
    await c.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    await c.until(() => document.querySelector('.lp-rail'), '变宽又出来');
  }],
  ['选的文件夹没开放给回环：弹窗写清原因和路径，提醒只加工作文件夹、之后去哪移除，点「把它加成项目」就加上；别的报错不拦', async (c) => {
    const dir = 'D:\\.MOTOR\\SG_test0923_generator5.5kw';
    await c.run((d) => { window.__dirP = window.lpDirNotOpen(new Error('这个文件夹还没开放给回环：' + d + '\n在「设置 → 这台电脑」把它添加成项目再试；主目录（C:\\Users\\me）里的文件夹不用添加。')); }, dir);
    await c.until(() => document.getElementById('dlg').open && document.getElementById('dlg-ok').textContent === '把它加成项目', '弹出「把它加成项目」');
    const t = await c.run(() => document.getElementById('dlg-title').textContent + '｜' + document.getElementById('dlg-body').textContent);
    if (!t.startsWith('这个文件夹还没开放给回环｜') || !t.includes(dir) || !t.includes('请只添加要处理的工作文件夹') || !t.includes('「设置 → 这台电脑」移除')) throw new Error('弹窗内容不对：' + t);
    await c.run(() => document.getElementById('dlg-ok').click());
    const ok = await c.run(() => window.__dirP); // 界面加完会重读节点列表，在列表里看到这个文件夹才算成（假服务的 /flow/nodes 会带上它）
    c.state.added = []; // 后面的步骤还用原来的示范项目
    if (ok !== true) throw new Error('加成项目后没返回成功');
    if (c.state.addedPath !== dir) throw new Error('添加的路径不对：' + c.state.addedPath);
    if ((await c.run(() => window.lpDirNotOpen(new Error('别的错')))) !== null) throw new Error('别的报错也被拦了');
  }],
  ['批准卡：验收命令不在允许清单时不给必败的「允许」，命令原文摆出来，点「加进允许清单并开跑」先加再批', async (c) => {
    const cmd = 'node -e "require(\'fs\').statSync(\'CODE_MANUAL.md\')"';
    await c.run(async (v) => {
      const start = { id: 'j-allow', project: 'todo-api', prompt: '编写项目代码说明书', mode: 'write', executor: 'codex', model: '', effort: '', verify: v, retries: 1, redVerify: [] };
      const d = await nodeJobDetail({ node: 'local-pc', start });
      const box = document.createElement('div'); box.id = 'walk-card'; box.innerHTML = nodeStartHtml(d); document.body.append(box);
    }, cmd);
    const seen = await c.run(() => { const b = document.getElementById('walk-card'); return { approve: !!b.querySelector('[data-act="node-approve"]'), pre: [...b.querySelectorAll('.node-allow pre')].map((x) => x.textContent), btn: b.querySelector('[data-act="node-allow-run"]')?.textContent }; });
    if (seen.approve || seen.btn !== '加进允许清单并开跑' || seen.pre[0] !== cmd) throw new Error('批准卡不对：' + JSON.stringify(seen));
    await c.run(() => document.querySelector('#walk-card [data-act="node-allow-run"]').click());
    for (let i = 0; i < 30 && (c.state.nodeActs || []).length < 2; i++) await c.wait(100);
    if ((c.state.nodeActs || []).join(',') !== 'allow:todo-api:' + cmd + ',approve:j-allow') throw new Error('点了之后的调用顺序不对：' + c.state.nodeActs);
    // 已在清单里的命令照旧只给「允许」
    const plain = await c.run(async () => { const d = await nodeJobDetail({ node: 'local-pc', start: { id: 'j-ok', project: 'todo-api', prompt: 'x', mode: 'write', executor: 'codex', verify: 'npm test', retries: 1, redVerify: [] } }); return /node-approve/.test(nodeStartHtml(d)) && !/node-allow-run/.test(nodeStartHtml(d)); });
    if (!plain) throw new Error('清单里已有的命令也出了「加进允许清单」');
    await c.run(() => document.getElementById('walk-card').remove());
  }],
  ['Code 会话：第一次进先出一次性引导（弹着时 Ctrl+F 不接），点「知道了」关掉并记住；跳点器出现，Ctrl+F 能找、Esc 只关查找条', async (c) => {
    await open(c, { 'lp.appMode': 'code', 'lp.codeSess': SESS.id }, () => document.querySelector('#cm-pad .lp-msg') && document.querySelector('.lp-rail .lp-tick'));
    // open() 清了本地记录，所以这是「第一次进 Code」：引导是模态框，开着时查找不接（loop-find.js：弹着确认框时不接）
    await c.until(() => document.querySelector('#cm-guide[open]'), '第一次进 Code 的引导');
    await ctrlF(c); await c.wait(300);
    if (await c.run(() => Boolean(document.querySelector('.lp-find')))) throw new Error('引导还弹着，Ctrl+F 就开了查找条');
    await c.run(() => document.querySelector('#cm-guide [data-cm="guide-ok"]').click());
    await c.until(() => !document.querySelector('#cm-guide, dialog[open]') && localStorage.getItem('lp.codeGuide') === '1', '点「知道了」后引导关掉并记住');
    await c.run(() => document.getElementById('cm-pad').focus());
    await findType(c, 'CHANGELOG');
    const n = await c.run(() => document.querySelector('.lp-find-n').textContent);
    if (!/^1 \/ [1-9]/.test(n)) throw new Error('Code 会话里没找到：' + n);
    await esc(c);
    await c.until(() => !document.querySelector('.lp-find'), 'Esc 关掉查找条');
    if (c.state.log.some((x) => /stop|interrupt|cancel/.test(x))) throw new Error('Esc 漏到了「停止这一轮」');
  }],
];

module.exports = { NOW, initial, route, SHOTS, WALK, NOTE_LINE, PATCH, FILES };
