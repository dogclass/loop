'use strict';
// 回环主界面打磨 UX-A 的纯函数（local/public/loop/loop-ux.js）：发送键、路径链接、下一个待处理、草稿。验收 docs/acceptance/loop-ux-a.md
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const ctx = vm.createContext({ URL }); // 浏览器里有 URL，vm 的空环境里没有
vm.runInContext(fs.readFileSync(require.resolve('../../local/public/loop/loop-ux.js'), 'utf8'), ctx);
const U = vm.runInContext('LPUX', ctx);
const plain = (x) => JSON.parse(JSON.stringify(x));

test('发送键：Enter 模式 Enter / Ctrl+Enter 发、Shift+Enter 换行；Ctrl 模式只认 Ctrl/⌘+Enter；输入法合成中一律不发', () => {
  const k = (o) => ({ key: 'Enter', shiftKey: false, ctrlKey: false, metaKey: false, altKey: false, isComposing: false, keyCode: 13, ...o });
  const now = 10_000;
  assert.equal(U.shouldSend(k({}), 'enter', 0, now), true);
  assert.equal(U.shouldSend(k({ shiftKey: true }), 'enter', 0, now), false);
  assert.equal(U.shouldSend(k({ ctrlKey: true }), 'enter', 0, now), true);
  assert.equal(U.shouldSend(k({}), 'ctrl', 0, now), false);
  assert.equal(U.shouldSend(k({ ctrlKey: true }), 'ctrl', 0, now), true);
  assert.equal(U.shouldSend(k({ metaKey: true }), 'ctrl', 0, now), true);
  assert.equal(U.shouldSend(k({ ctrlKey: true, shiftKey: true }), 'ctrl', 0, now), false);
  assert.equal(U.shouldSend(k({ isComposing: true }), 'enter', 0, now), false);
  assert.equal(U.shouldSend(k({ keyCode: 229 }), 'enter', 0, now), false);
  assert.equal(U.shouldSend(k({}), 'enter', now - 20, now), false, '合成刚结束的那一下回车');
  assert.equal(U.shouldSend(k({}), 'enter', now - 200, now), true);
  assert.equal(U.shouldSend(k({ key: 'a' }), 'enter', 0, now), false);
  assert.equal(U.shouldSend(k({ altKey: true }), 'enter', 0, now), false);
  assert.equal(U.sendMode('乱写'), 'enter');
  assert.equal(U.keyHint('enter'), 'Enter 发送，Shift+Enter 换行');
  assert.equal(U.keyHint('ctrl', '派单'), 'Ctrl+Enter 派单，Enter 换行');
  // 真手机（有 LoopPhone）不提快捷键；电脑窗口拖窄照常提
  try {
    ctx.window = { LoopPhone: {} };
    assert.equal(U.keyHint('enter', '派单'), '');
    ctx.window = {};
    assert.equal(U.keyHint('enter', '派单'), 'Enter 派单，Shift+Enter 换行');
  } finally { delete ctx.window; }
});

test('路径链接：认带斜杠或带行号的相对路径，URL、<pre>、已有链接、版本号和普通词不动', () => {
  const L = (h) => U.linkPaths(h);
  const one = L('<p>看 <code>remote/flow.js:240</code> 和 a/b.ts#L12。</p>');
  assert.match(one, /<code><button type="button" class="lp-path" data-lpt="path" data-path="remote\/flow\.js" data-line="240"[^>]*>remote\/flow\.js:240<\/button><\/code>/);
  assert.match(one, /data-path="a\/b\.ts" data-line="12"[^>]*>a\/b\.ts#L12<\/button>。/);
  assert.match(L('改了 docs/a.md，'), /data-path="docs\/a\.md" data-line=""/);
  assert.match(L('见 flow.js:10-20'), /data-path="flow\.js" data-line="10"[^>]*>flow\.js:10-20</);
  // 不该动的
  for (const h of ['https://github.com/a/b.js', 'flow.js 没行号也没斜杠', '版本 1.2.3 和 v1.5', 'mail@x.com', '<pre>remote/flow.js:240</pre>', '<a href="#">remote/flow.js</a>', '~/work/x.js', 'G:\\a\\b.js', '.env:3']) {
    assert.equal(L(h), h, h);
  }
  // 转义过的引号旁边照样认
  assert.match(L('&quot;remote/x.js:3&quot;'), /&quot;<button[^>]*data-path="remote\/x\.js" data-line="3"[^>]*>remote\/x\.js:3<\/button>&quot;/);
  // <pre> 之后恢复
  assert.match(L('<pre>a/b.js</pre><p>c/d.js</p>'), /^<pre>a\/b\.js<\/pre><p><button[^>]*data-path="c\/d\.js"/);
});

test('路径对上本单文件、行号找最近的改动行', () => {
  const files = [{ path: 'remote/flow.js' }, { path: 'local/public/loop/loop-task.js' }];
  assert.equal(U.matchFile(files, 'remote/flow.js'), 'remote/flow.js');
  assert.equal(U.matchFile(files, 'loop/loop-task.js'), 'local/public/loop/loop-task.js');
  assert.equal(U.matchFile(files, 'vps-console/remote/flow.js'), 'remote/flow.js');
  assert.equal(U.matchFile(files, 'remote/other.js'), '');
  const P = { files: [{ file: 'a.js', head: 0 }], rows: [{ i: 0, file: 'a.js' }, { i: 3, file: 'a.js', n: 10 }, { i: 4, file: 'a.js', n: 11 }, { i: 6, file: 'a.js', n: 40 }] };
  assert.deepEqual(plain(U.lineRow(P, 'a.js', 11)), { head: 0, i: 4, exact: true });
  assert.deepEqual(plain(U.lineRow(P, 'a.js', 30)), { head: 0, i: 4, exact: false });
  assert.deepEqual(plain(U.lineRow(P, 'a.js', 2)), { head: 0, i: null, exact: false });
  assert.deepEqual(plain(U.lineRow(P, 'a.js', 0)), { head: 0, i: null, exact: false });
  assert.equal(U.lineRow(P, 'b.js', 1), null);
});

test('下一个待处理：按派单时间，当前之后第一张、到头绕回；只有当前一张时没有', () => {
  const J = [{ id: 'a', status: 'awaiting', createdAt: 1 }, { id: 'b', status: 'running', createdAt: 2 }, { id: 'c', status: 'conflict', createdAt: 3 }, { id: 'd', status: 'awaiting-impact', createdAt: 4 }];
  assert.equal(U.nextWaiting(J, 'a'), 'c');
  assert.equal(U.nextWaiting(J, 'd'), 'a');
  assert.equal(U.nextWaiting(J, 'b'), 'a', '当前不是待处理的：从第一张开始');
  assert.equal(U.nextWaiting([J[0]], 'a'), '');
  assert.equal(U.nextWaiting([J[0]], 'x'), 'a');
  assert.equal(U.nextWaiting([], 'a'), '');
  assert.equal(U.waiting('awaiting-start'), true);
  assert.equal(U.waiting('running'), false);
});

test('草稿：新任务 / 每一单 / 每个对话各一份，空串删除，长文完整保留', () => {
  const m = new Map(), st = { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, v), removeItem: (k) => m.delete(k) };
  assert.equal(U.draftKey('task', 'j1', 'c1'), 't:j1');
  assert.equal(U.draftKey('chat', 'j1', 'c1'), 'c:c1');
  assert.equal(U.draftKey('new', 'j1', 'c1'), 'new');
  U.draftPut('t:j1', '写一半', st);
  assert.equal(U.draftGet('t:j1', st), '写一半');
  assert.equal(U.draftGet('t:j2', st), '');
  U.draftPut('t:j1', '', st);
  assert.equal(m.size, 0);
  const long = '草稿'.repeat(25000) + '末尾保留';
  U.draftPut('new', long, st);
  assert.equal(U.draftGet('new', st), long);
  const bad = { getItem() { throw Error('no'); }, setItem() { throw Error('no'); } };
  assert.equal(U.draftGet('new', bad), '');
  U.draftPut('new', 'x', bad); // 不抛
});

test('主页模型菜单：几家的模型 id 统一成好认的名字，强度按从低到高排，胶囊上自动的部分不写', () => {
  assert.equal(U.modelName('gpt-6.2-sol'), 'GPT-6.2 Sol');
  assert.equal(U.modelName('alibaba-cn/glm-5.3-prime'), 'GLM-5.3 Prime');
  assert.equal(U.modelName('claude-opus-5-5'), 'Claude Opus 5.5');
  assert.equal(U.modelName('gemini-4-neon'), 'Gemini 4 Neon');
  assert.equal(U.modelName('alibaba-cn/kimi-k2.6'), 'Kimi K2.6');
  assert.equal(U.modelName(''), '');
  assert.deepEqual(plain(U.effSort(['high', 'xhigh', 'medium', 'low', 'high', '乱写'])), ['low', 'medium', 'high', 'xhigh']);
  assert.equal(U.effName('xhigh'), '超高'); assert.equal(U.effName(''), '自动');
  assert.equal(U.pickLabel('反重力', 'gemini-4-neon', 'xhigh'), '反重力 · Gemini 4 Neon · 超高');
  assert.equal(U.pickLabel('Codex', '', ''), 'Codex · 自动');
  assert.equal(U.pickLabel('Codex', '', 'high'), 'Codex · 自动 · 高');
});

test('主页模型菜单：先露最强和日常的几个，旧版和其余收进「更多模型」，说明用大白话', () => {
  const L = [{ id: 'a', tier: 'light' }, { id: 'b', tier: 'heavy' }, { id: 'c', tier: 'mid' }, { id: 'd', old: true, tier: 'heavy' }, { id: 'e' }, { id: 'f', tier: 'vision' }];
  const g = U.modelGroups(L, 3);
  assert.deepEqual(g.top.map((m) => m.id), ['b', 'c', 'f']);
  assert.deepEqual(g.rest.map((m) => m.id), ['a', 'd', 'e'], '其余照原顺序');
  assert.equal(U.modelNote({ tier: 'heavy' }), '最强，适合难活');
  assert.equal(U.modelNote({ tier: 'light', free: true, old: true }), '轻快，省额度 · 免费 · 旧版');
  assert.equal(U.modelNote({}), '');
});

test('额度重置时间：今天只写几点，一周内写周几，再远写日期；秒、毫秒、ISO 都认', () => {
  const now = new Date(2026, 11, 7, 10, 0).getTime(); // 周一
  assert.equal(U.resetText(new Date(2026, 11, 7, 15, 5).getTime(), now), '15:05 重置');
  assert.equal(U.resetText(new Date(2026, 11, 8, 3, 0).getTime() / 1000, now), '周二 03:00 重置');
  assert.equal(U.resetText(new Date(2026, 11, 20, 9, 30).toISOString(), now), '12月20日 09:30 重置');
  assert.equal(U.resetText('乱写', now), '');
});

// ---- UX-C ④（docs/acceptance/loop-ux-c4.md） ----
const memStore = (init) => { const m = new Map(init ? [[U.META_KEY, init]] : []); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), raw: () => m.get(U.META_KEY) }; };

test('置顶 / 归档 / 重命名：坏 JSON 当空、空补丁删条目、超过上限先丢最旧的', () => {
  assert.deepEqual(plain(U.metaGet(memStore('{坏'))), {});
  assert.deepEqual(plain(U.metaGet(memStore('[1]'))), {});
  const st = memStore();
  U.metaSet('a', { pin: 5, name: '新名' }, st);
  assert.equal(U.metaGet(st).a.name, '新名');
  U.metaSet('a', { pin: 0, name: '' }, st);
  assert.equal(U.metaGet(st).a, undefined, '全清空了就不留条目');
  const big = memStore();
  for (let i = 0; i < U.META_MAX + 3; i++) U.metaSet('j' + i, { arch: 1 }, big);
  const all = U.metaGet(big);
  assert.equal(Object.keys(all).length, U.META_MAX);
  assert.ok(all['j' + (U.META_MAX + 2)], '最新的留着');
});

test('标题和左栏：改过名用新名；置顶单独一组按置顶时间倒序，归档的不进左栏', () => {
  const meta = { a: { name: '改过的' }, b: { pin: 1 }, c: { pin: 9 }, d: { arch: 3, pin: 4 } };
  assert.equal(U.showTitle('a', '原名', meta), '改过的');
  assert.equal(U.showTitle('x', '原名', meta), '原名');
  const s = U.sideSplit([{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }, { id: 'e' }], meta);
  assert.deepEqual(plain(s.pinned.map((j) => j.id)), ['c', 'b']);
  assert.deepEqual(plain(s.rest.map((j) => j.id)), ['a', 'e']);
  assert.deepEqual(plain(U.MENU_KEYS), { p: 'pin', r: 'rename', c: 'copy', a: 'archive', d: 'delete' });
});

test('用时、token、完成印章：缺哪项不写哪项', () => {
  assert.equal(U.durText(45_000), '45 秒');
  assert.equal(U.durText(125_000), '2 分 05 秒');
  assert.equal(U.durText(3_780_000), '1 小时 03 分');
  assert.equal(U.clock(65_000), '1:05');
  assert.equal(U.clock(3_725_000), '1:02:05');
  assert.equal(U.kTok(950), '950');
  assert.equal(U.kTok(12_400), '12k');
  assert.equal(U.kTok(1_250_000), '1.3M');
  assert.equal(U.tokSum({ in: 10, out: 5, cached: 100 }), 115);
  assert.equal(U.stampText({ ms: 125_000, cost: 0.123, files: 3 }), '用时 2 分 05 秒 · $0.12 · 改了 3 个文件');
  assert.equal(U.stampText({ ms: 0, cost: 0.004, files: 0 }), '<$0.01');
  assert.equal(U.stampText({}), '');
});

test('执行者进度卡：在跑写家字母章 + 最近一步 + 用时（留空给时钟）+ 工具次数；开跑后不再显示「等你允许」', () => {
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
  const exName = (x) => ({ codex: 'Codex', agy: '反重力', claude: 'Claude' }[x] || x);
  const run = { id: 'a', executor: 'codex', status: 'running', startedAt: 1000, act: { step: '跑 npm test', tools: 4 }, progress: '等你允许在 local-pc 上跑' };
  const v = plain(U.actView(run));
  assert.deepEqual([v.live, v.tone, v.step, v.t0, v.tools], [true, 'run', '跑 npm test', 1000, 4]);
  const h = U.actCard(run, { esc, exName });
  assert.match(h, /class="lp-act tone-run live"/);
  assert.match(h, /<span class="lp-act-ic" data-ex="codex" title="Codex" aria-label="Codex">Cx<\/span>/);
  assert.match(h, /<span class="lp-act-step" role="status">跑 npm test<\/span>/);
  assert.match(h, /<span class="lp-clock" data-t0="1000"><\/span>/, '用时不进 HTML：重画时字符串不变');
  assert.match(h, /工具 4 次/);
  assert.doesNotMatch(h, /<button|<div/, '只用 span，能放进按钮');
  // 旧节点没有 act：退回最近一行日志，但「等你允许」那句不算
  assert.equal(U.actView({ ...run, act: null }).step, '正在启动…');
  assert.equal(U.actView({ ...run, act: null, progress: 'Codex 开始在 local-pc 上做' }).step, 'Codex 开始在 local-pc 上做');
  // 带标题的（对话里的派单卡）第一行写标题和状态，内容转义
  const t = U.actCard({ ...run, title: '<b>修</b>' }, { esc, exName, stName: () => '在跑', title: '<b>修</b>' });
  assert.match(t, /<span class="lp-act-title">&lt;b>修&lt;\/b><\/span><span class="lp-act-st">在跑<\/span>/);
  assert.doesNotMatch(t, /<b>/);
});

test('执行者进度卡：活着没动静 / 可能卡住 / 反重力跑完才交回 / 排队 各自的样子', () => {
  const esc = (s) => String(s);
  const base = { executor: 'agy', status: 'running', startedAt: 1 };
  const quiet = U.actView({ ...base, act: { step: '读 a.js', tools: 1 }, pace: '仍在运行 · 最近活动 4 分钟前' });
  assert.deepEqual([quiet.tone, quiet.note], ['quiet', '仍在运行 · 最近活动 4 分钟前']);
  assert.equal(U.actView({ ...base, act: { step: 'x' }, pace: '已经 12 分钟没有新动静，进程也没在用 CPU：可能卡住了' }).tone, 'stuck');
  const blind = U.actView({ ...base, act: { blind: true, tools: 0 }, pace: '仍在运行 · 反重力跑完才一次性交回结果，中途看不到过程' });
  assert.equal(blind.step, '在做，跑完才一次性交回结果');
  assert.match(U.actCard({ ...base, act: { blind: true } }, { esc }), /data-ex="agy"[^>]*>反</);
  const q = U.actView({ executor: 'codex', status: 'awaiting-start' });
  assert.deepEqual([q.live, q.tone, q.step, q.t0], [true, 'queue', '等你允许开跑', 0]);
  assert.doesNotMatch(U.actCard({ executor: 'codex', status: 'queued', pace: '前面还有 1 单' }, { esc }), /lp-clock/, '没开跑不走钟');
});

test('执行者进度卡：做完一句结论 + 改了几个文件；出错写错误；只读写明没改', () => {
  const esc = (s) => String(s);
  const done = U.actView({ executor: 'claude', status: 'done', concl: '加了进度卡。\n细节见下', files: ['a', 'b'], startedAt: 0, execMs: 65_000, act: { tools: 7 } });
  assert.deepEqual([done.live, done.tone, done.step, done.note, done.ms, done.tools], [false, 'ok', '加了进度卡。', '改了 2 个文件', 65_000, 7]);
  const h = U.actCard({ executor: 'claude', status: 'done', concl: '加了进度卡', files: 2, execMs: 65_000 }, { esc });
  assert.match(h, /<span>1 分 05 秒<\/span>/);
  assert.doesNotMatch(h, /lp-clock|role="status"/, '做完的不走钟、不是实时状态');
  assert.equal(U.actView({ status: 'done', mode: 'read', files: 0 }).note, '只读，没改文件');
  const bad = U.actView({ status: 'failed', error: '超时退出\n栈……', files: 3 });
  assert.deepEqual([bad.tone, bad.step, bad.note], ['bad', '超时退出', '']);
  assert.equal(U.actView({ status: 'cancelled' }).note, '');
});

test('同一轮派出的几单收成一组：按你说的话分轮，表头数在跑 / 做完 / 出错 / 等你看', () => {
  const items = [{ role: 'user' }, { role: 'job', j: { id: 'a' } }, { role: 'assistant' }, { role: 'job', j: { id: 'b' } }, { role: 'user' }, { role: 'job', j: { id: 'c' } }];
  assert.deepEqual(plain([...U.actRounds(items)]),[['a', 1], ['b', 1], ['c', 2]]);
  const head = U.actGroupHead([{ status: 'running' }, { status: 'queued' }, { status: 'done' }, { status: 'failed' }, { status: 'awaiting' }]);
  assert.equal(head, '这一轮派出 5 单：2 在跑 · 1 做完 · 1 出错 · 1 等你看');
});

test('走着的用时：数字变了才写，窗口隐藏时不走', () => {
  const el = (t0, pre) => ({ dataset: { t0: String(t0), ...(pre && { pre }) }, textContent: '' });
  const a = el(0), b = el(5000, '已跑 ');
  const root = { querySelectorAll: (sel) => (assert.equal(sel, '.lp-clock[data-t0]'), [a, b]) };
  assert.equal(U.tickClocks(root, 65_000), 2);
  assert.deepEqual([a.textContent, b.textContent], ['1:05', '已跑 1:00']);
  assert.equal(U.tickClocks(root, 65_400), 0, '同一秒内不重写');
  ctx.document = { hidden: true };
  try { assert.equal(U.tickClocks(root, 999_000), 0); assert.equal(a.textContent, '1:05'); } finally { delete ctx.document; }
});

test('主控对话每轮用时：从你说的那句算到这一轮最后一条回复', () => {
  const r = U.chatTurnMs([
    { n: 1, role: 'user', t: 1000 }, { n: 2, role: 'tool', t: 2000 }, { n: 3, role: 'assistant', t: 3000 }, { n: 4, role: 'assistant', t: 9000 },
    { n: 5, role: 'user', t: 10_000 }, { n: 6, role: 'sys', t: 11_000 },
    { n: 7, role: 'user', t: 20_000 }, { n: 8, role: 'assistant', t: 26_000 },
  ]);
  assert.deepEqual(plain(r), { 4: 8000, 8: 6000 });
});

// ---- UX-C ⑤ 改动区 ----
const viewStore = (init) => { const m = new Map(init === undefined ? [] : [[U.VIEW_KEY, init]]); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), raw: () => m.get(U.VIEW_KEY) }; };
const F = (path, add = 0, del = 0, extra = {}) => ({ path, st: 'M', add, del, ...extra });

test('视图设置：没存过、坏 JSON、类型不对都按默认；只存认识的键', () => {
  assert.deepEqual(plain(U.viewGet(viewStore())), { tree: true, guides: true });
  assert.deepEqual(plain(U.viewGet(viewStore('{oops'))), { tree: true, guides: true });
  assert.deepEqual(plain(U.viewGet(viewStore('[1]'))), { tree: true, guides: true });
  assert.deepEqual(plain(U.viewGet(viewStore('{"tree":"no","guides":false}'))), { tree: true, guides: false });
  const st = viewStore();
  assert.deepEqual(plain(U.viewSet({ tree: false, other: 1 }, st)), { tree: false, guides: true });
  assert.deepEqual(JSON.parse(st.raw()), { tree: false, guides: true });
  assert.deepEqual(plain(U.viewSet({ guides: false }, st)), { tree: false, guides: false });
  const bad = { getItem() { throw Error('no'); }, setItem() { throw Error('no'); } };
  assert.deepEqual(plain(U.viewSet({ tree: false }, bad)), { tree: false, guides: true }); // 存不了也不抛
});

test('筛选文件：空格分词都要对上，不分大小写，改名的连旧路径一起找；空串原样', () => {
  const L = [F('local/public/loop/loop-task.js'), F('local/public/loop/loop.css'), F('remote/flow-file.js'), F('docs/New.md', 0, 0, { from: 'docs/old-name.md' })];
  assert.equal(U.fileFilter(L, '  '), L);
  assert.deepEqual(plain(U.fileFilter(L, 'LOOP js').map((f) => f.path)), ['local/public/loop/loop-task.js']);
  assert.deepEqual(plain(U.fileFilter(L, 'flow').map((f) => f.path)), ['remote/flow-file.js']);
  assert.deepEqual(plain(U.fileFilter(L, 'old-name').map((f) => f.path)), ['docs/New.md']);
  assert.deepEqual(plain(U.fileFilter(L, 'nothing')), []);
  assert.deepEqual(plain(U.fileFilter(null, 'a')), []);
});

test('文件树：目录在前按名排，单子目录链并成一行，目录行带合计，根目录文件在最后', () => {
  const rows = U.fileTree([
    F('local/public/loop/loop-task.js', 10, 2), F('README.md', 1, 0), F('local/public/loop/loop.css', 5, 0),
    F('local/public/flow.js', 3, 3), F('remote/test/a.test.js', 7, 0), F('docs/x.md', 0, 4),
  ]);
  const show = rows.map((r) => (r.dir ? `${'  '.repeat(r.depth)}[${r.label}] ${r.n} +${r.add} -${r.del}` : `${'  '.repeat(r.depth)}${r.label}`));
  assert.deepEqual(plain(show), [
    '[docs] 1 +0 -4', '  x.md',
    '[local/public] 3 +18 -5', '  [loop] 2 +15 -2', '    loop-task.js', '    loop.css', '  flow.js',
    '[remote/test] 1 +7 -0', '  a.test.js',
    'README.md',
  ]);
  const css = rows.find((r) => r.file && r.label === 'loop.css');
  assert.deepEqual(plain(css.up), ['local/public', 'local/public/loop']);
  assert.equal(rows.find((r) => r.dir === 'local/public/loop').label, 'loop');
  assert.deepEqual(plain(U.fileTree([F('a.js'), F('b.js')]).map((r) => r.label)), ['a.js', 'b.js']); // 全在根目录：就是平的
  assert.deepEqual(plain(U.fileTree(null)), []);
});

test('转到文件：文件名开头 > 文件名包含 > 路径包含 > 按顺序包含各字符，对不上的不出现', () => {
  const L = [F('local/public/loop/loop-task.js'), F('tools/task/run.js'), F('remote/flow-file.js'), F('docs/my-task-notes.md'), F('task.md')];
  assert.deepEqual(plain(U.gotoRank(L, 'task').map((f) => f.path)), ['task.md', 'docs/my-task-notes.md', 'local/public/loop/loop-task.js', 'tools/task/run.js']);
  assert.deepEqual(plain(U.gotoRank(L, 'lptk').map((f) => f.path)), ['local/public/loop/loop-task.js']); // l…p…t…k
  assert.deepEqual(plain(U.gotoRank(L, 'FLOW').map((f) => f.path)), ['remote/flow-file.js']);
  assert.deepEqual(plain(U.gotoRank(L, 'zzz')), []);
  assert.equal(U.gotoRank(L, '').length, 5);
});

test('缩进单位：Tab 多按 Tab，空格看有没有 2 格的缩进，没缩进按 4', () => {
  assert.deepEqual(plain(U.indentUnit('a\n\tb\n\t\tc\n')), { tab: true, n: 4 });
  assert.deepEqual(plain(U.indentUnit('a {\n  b {\n    c\n  }\n}')), { tab: false, n: 2 });
  assert.deepEqual(plain(U.indentUnit('def a():\n    b\n        c\n')), { tab: false, n: 4 });
  assert.deepEqual(plain(U.indentUnit('no indent\nat all')), { tab: false, n: 4 });
  assert.deepEqual(plain(U.indentUnit('')), { tab: false, n: 4 });
});

test('本单新增的行号：只取这个文件的新增行', () => {
  const P = { rows: [{ c: 'add', file: 'a.js', n: 3 }, { c: 'ctx', file: 'a.js', n: 4 }, { c: 'del', file: 'a.js', o: 5 }, { c: 'add', file: 'a.js', n: 5 }, { c: 'add', file: 'b.js', n: 1 }] };
  assert.deepEqual([...U.addedLines(P, 'a.js')], [3, 5]);
  assert.equal(U.addedLines(null, 'a.js').size, 0);
});

test('改动区快捷键：Ctrl+Shift+D 改动、Ctrl+Shift+F 文件、Ctrl+P 转到文件，带 Alt 不算', () => {
  const k = (key, o = {}) => U.panelKey({ key, ctrlKey: true, shiftKey: false, altKey: false, metaKey: false, ...o });
  assert.equal(k('D', { shiftKey: true }), 'diff');
  assert.equal(k('f', { shiftKey: true }), 'file');
  assert.equal(k('p'), 'goto');
  assert.equal(k('P', { ctrlKey: false, metaKey: true }), 'goto');
  assert.equal(k('p', { shiftKey: true }), '');
  assert.equal(k('d'), '');
  assert.equal(k('d', { shiftKey: true, altKey: true }), '');
  assert.equal(k('p', { ctrlKey: false }), '');
  assert.equal(U.panelKey(null), '');
});

test('弹出菜单避开自绘顶栏：往上弹时顶边落在顶栏下面，放不下的在菜单里滚；下面放得下就往下', () => {
  const P = (...a) => ({ ...U.menuPlace(...a) }); // 另一个上下文里造的对象，摊开再比
  // 程序窗口：顶栏 34，按钮 394..424，窗口高 690，菜单内容 718 → 往上，顶边 42，最多 346 高
  assert.deepEqual(P(394, 424, 690, 718, 34), { down: false, maxH: 346, top: 42 });
  // 浏览器里没有顶栏：同样的位置顶边到 8
  assert.deepEqual(P(394, 424, 690, 718, 0), { down: false, maxH: 380, top: 8 });
  // 内容不高、下面放得下：贴着按钮往下
  assert.deepEqual(P(381, 411, 690, 229, 34), { down: true, maxH: 265, top: 417 });
  // 往上弹而内容比空位矮：菜单底边贴着按钮上沿
  assert.equal(U.menuPlace(500, 530, 690, 200, 34).top, 294);
  // 窗口很矮：往上弹的高度不超过顶栏以下的可用空间
  const tiny = U.menuPlace(100, 130, 180, 600, 34);
  assert.ok(tiny.top >= 42 && tiny.top + tiny.maxH <= 180, JSON.stringify(tiny));
});

test('思考强度二级菜单的位置：优先主菜单右边，放不下放左边，窄窗口盖在上面；不越过顶栏、不出窗口底', () => {
  const P = (...a) => ({ ...U.subPlace(...a) });
  // 主菜单 600..960，窗口宽 1280：右边放得下，顶边对着那一行（往上让 6 对齐菜单内边距）
  assert.deepEqual(P(600, 960, 300, 210, 240, 1280, 720, 34), { side: 'right', left: 966, maxH: 670, top: 294 });
  // 主菜单贴着窗口右边：放左边
  assert.deepEqual(P(900, 1260, 300, 210, 240, 1280, 720, 34), { side: 'left', left: 684, maxH: 670, top: 294 });
  // 窄窗口两边都放不下：靠右盖在主菜单上
  assert.equal(P(16, 376, 300, 210, 240, 392, 720, 0).side, 'over');
  assert.equal(P(16, 376, 300, 210, 240, 392, 720, 0).left, 174);
  // 那一行靠近窗口底：整个二级菜单往上挪到放得下
  assert.equal(P(600, 960, 650, 210, 240, 1280, 720, 34).top, 472);
  // 那一行在顶栏附近：顶边不越过顶栏
  assert.equal(P(600, 960, 30, 210, 240, 1280, 720, 34).top, 42);
});

test('技能与工具：对照表一格怎么显示、点了做什么', () => {
  const c = (x) => ({ ...U.toolCell(x) });
  assert.deepEqual(c({ status: 'have' }), { t: '已有', k: 'ok', act: 'open', tip: '' });
  assert.equal(c({ status: 'have', check: { ok: true, toolCount: 26 } }).tip, '检查过：能起来，26 个工具');
  assert.deepEqual([c({ status: 'have', check: { ok: false, error: '超时' } }).t, c({ status: 'have', check: { ok: false, error: '超时' } }).k], ['起不来', 'bad']);
  assert.equal(c({ status: 'have', conflict: true }).t, '内容不同');
  assert.deepEqual([c({ status: 'can' }).t, c({ status: 'can' }).act], ['同步', 'sync']);
  assert.deepEqual([c({ status: 'login', why: '到 Claude 里登录' }).t, c({ status: 'login', why: '到 Claude 里登录' }).tip], ['要登录', '到 Claude 里登录']);
  assert.equal(c({ status: 'claudeOnly', slots: ['default'] }).t, '账号自带');
  assert.deepEqual([c({ status: 'claudeOnly' }).t, c({ status: 'claudeOnly' }).act], ['只在 Claude', '']);
  assert.equal(c({ status: 'error', why: '读不了：第 3 行' }).t, '读不了');
  assert.equal(c({ status: 'na', why: '反重力没有 Skills' }).tip, '反重力没有 Skills');
  assert.equal(c(undefined).t, '不支持');
});

test('技能与工具：同步从哪家拿、副标题、目录筛选、装没装、能不能升级', () => {
  const row = { kind: 'mcp', name: 'GitHub', transport: 'stdio', command: 'npx', args: ['-y', 'pkg@1.0.0'], origin: 'vpsc', pin: '1.0.0',
    cells: { claude: { status: 'can' }, codex: { status: 'login' }, agy: { status: 'have' } } };
  assert.equal(U.toolSource(row), 'codex', '按 Claude → Codex → 反重力 取第一个已有的，要登录的也算有');
  assert.equal(U.toolSource({ cells: { claude: { status: 'can' }, codex: { status: 'na' } } }), '');
  assert.equal(U.toolSub(row), 'npx -y pkg@1.0.0');
  assert.equal(U.toolSub({ kind: 'mcp', transport: 'http', url: 'https://a.example/mcp' }), 'https://a.example/mcp');
  assert.equal(U.toolSub({ kind: 'skill', name: 'pdf', dirName: 'pdf-tools' }), 'Skill · pdf-tools');
  assert.equal(U.toolSub({ kind: 'skill', name: 'pdf', dirName: 'pdf' }), 'Skill');
  const cat = [{ kind: 'mcp', name: 'github', title: 'GitHub', trust: 'official', pin: '1.2.0', description: '读写仓库' }, { kind: 'mcp', name: 'notes', trust: 'registry', pin: '2.0.0', repo: 'x/notes-mcp' }];
  assert.deepEqual(U.catFilter(cat, 'top', '').map((x) => x.name), ['github']);
  assert.deepEqual(U.catFilter(cat, 'reg', '').map((x) => x.name), ['notes']);
  assert.deepEqual(U.catFilter(cat, 'top', 'NOTES-mcp').map((x) => x.name), ['notes'], '有搜索词就全目录里搜，不分页签');
  assert.equal(U.catFilter(cat, 'top', '仓库').length, 1);
  assert.equal(U.catInstalled(cat[0], [row]), true, '同名不分大小写');
  assert.equal(U.catInstalled(cat[1], [row]), false);
  assert.equal(U.catInstalled(cat[0], [{ ...row, cells: { claude: { status: 'can' } } }]), false, '一家都没有不算装了');
  assert.equal(U.toolUpgrade(row, cat).pin, '1.2.0');
  assert.equal(U.toolUpgrade({ ...row, origin: 'manual' }, cat), null, '手装的不提升级');
  assert.equal(U.toolUpgrade({ ...row, pin: '1.2.0' }, cat), null);
});

test('技能与工具：写操作和检查的结果说成一句话，不带任何密钥内容', () => {
  assert.equal(U.toolResultText({ ok: true, applied: [{ tool: 'claude' }, { tool: 'codex' }], skipped: [{ tool: 'agy', status: 'na' }] }), '已写进 Claude、Codex；反重力 不支持，跳过');
  assert.equal(U.toolResultText({ ok: false, applied: [], conflicts: [{ tool: 'codex' }], errors: [{ tool: 'agy', error: '这个配置文件读不懂，先手工修好' }] }), 'Codex 已有同名但内容不同，没有覆盖；反重力：这个配置文件读不懂，先手工修好');
  assert.equal(U.toolResultText({ ok: true, applied: [], skipped: [{ tool: 'claude', why: '源工具已有' }] }), '没有需要改的');
  assert.equal(U.checkText(null), '还没检查');
  assert.equal(U.checkText({ ok: true, toolCount: 7 }), '能起来 · 7 个工具');
  assert.equal(U.checkText({ ok: false, status: 'login', why: '到 Codex 里登录一次' }), '要先登录：到 Codex 里登录一次');
  assert.equal(U.checkText({ ok: false, status: 'error', error: 'x'.repeat(500) }).length, 4 + 300);
});

test('UX-B：/ 和 @ 只在行首或空白之后触发，URL、路径、邮箱、中间有空白都不弹', () => {
  assert.deepEqual(plain(U.triggerAt('/rev', 4, '/')), { start: 0, q: 'rev' });
  assert.deepEqual(plain(U.triggerAt('先看看 /st', 7, '/')), { start: 4, q: 'st' });
  assert.deepEqual(plain(U.triggerAt('第一行\n/', 5, '/')), { start: 4, q: '' });
  assert.equal(U.triggerAt('https://x.com/a', 15, '/'), null);
  assert.equal(U.triggerAt('看 remote/flow.js', 16, '/'), null);
  assert.equal(U.triggerAt('/review 这单', 10, '/'), null, '命令后面打了空格就不再弹');
  assert.equal(U.triggerAt('/rev', 4, '@'), null);
  assert.deepEqual(plain(U.triggerAt('改 @loop-ta', 10, '@')), { start: 2, q: 'loop-ta' });
  const mail = '发到 a' + '@' + 'b.com';
  assert.equal(U.triggerAt(mail, mail.length, '@'), null, '邮箱');
  assert.deepEqual(plain(U.triggerAt('@remote/fl', 10, '@')), null, '@ 后面带 / 的先不弹（路径在 / 之后继续打时已离开触发段）');
  assert.deepEqual(plain(U.triggerAt('/rev 后面', 4, '/')), { start: 0, q: 'rev' }, '只看光标前');
});

test('UX-B：动作排序——空查询只露 pinned 6 条；名称命中时滤掉纯描述命中；别名同名称；同 rank 按 pinned', () => {
  const A = [
    { slash: 'review', pinned: 1, title: '审查改动', desc: '对任务补丁补做只读审查' },
    { slash: 'status', pinned: 2, title: '查看状态', desc: '查看任务状态' },
    { slash: 'cost', pinned: 3, title: '查看花费', desc: '查看任务账本' },
    { slash: 'compact', pinned: 4, title: '压缩主控对话', desc: '摘要压缩' },
    { slash: 'doctor', pinned: 5, title: '诊断检查', desc: '汇总执行者' },
    { slash: 'memory', pinned: 6, title: '打回规则与记忆', desc: '打开规则页' },
    { slash: 'context', pinned: 0, title: '上下文用量', desc: '查看上下文窗口占用' },
    { slash: 'config', pinned: 0, aliases: ['settings'], title: '工作流设置', desc: '打开设置页' },
    { slash: 'commit', pinned: 0, title: '提交说明', desc: '起草 Git 提交说明', argHint: '<单号> [--msg …]' },
    { slash: 'ci-rework', pinned: 0 },
    { slash: null, title: '没有界面入口的' },
  ];
  assert.deepEqual(plain(U.actionRank(A, '').map((a) => a.slash)), ['review', 'status', 'cost', 'compact', 'doctor', 'memory']);
  assert.deepEqual(plain(U.actionRank(A, '/cost').map((a) => a.slash)), ['cost'], '完全一致，描述里带「花费」的不混进来');
  assert.deepEqual(plain(U.actionRank(A, 'co').map((a) => a.slash)), ['cost', 'compact', 'commit', 'config', 'context'], '前缀：pinned 在前，其余按名称');
  assert.deepEqual(plain(U.actionRank(A, 'settings').map((a) => a.slash)), ['config'], '别名');
  assert.deepEqual(plain(U.actionRank(A, 'rework').map((a) => a.slash)), ['ci-rework'], '分词前缀');
  assert.deepEqual(plain(U.actionRank(A, 'view').map((a) => a.slash)), ['review'], '名称包含');
  assert.deepEqual(plain(U.actionRank(A, '设置').map((a) => a.slash)), ['config'], '只有描述命中时才列描述命中');
  assert.deepEqual(plain(U.actionRank(A, '--msg').map((a) => a.slash)), ['commit'], '参数提示');
  assert.deepEqual(plain(U.actionRank(A, 'zzz')), []);
});

test('UX-B：↑ 翻历史——最近在前、去重、最多 20 条、像密钥的不存、翻到底回空框', () => {
  let L = [];
  for (let i = 0; i < 25; i++) L = U.histPush(L, '第 ' + i + ' 句');
  assert.equal(L.length, 20);
  assert.equal(L[0], '第 24 句');
  L = U.histPush(L, '第 10 句');
  assert.equal(L[0], '第 10 句');
  assert.equal(L.filter((x) => x === '第 10 句').length, 1);
  assert.equal(U.histPush(['a'], '  ')[0], 'a');
  assert.deepEqual(plain(U.histPush(['a'], '用这个 key ' + ['sk', 'abcdefghijklmnopqrstuvwxyz123456'].join('-'))), ['a']);
  assert.deepEqual(plain(U.histPush(['a'], 'x'.repeat(4001))), ['a']);
  assert.equal(U.looksSecret(['ghp', 'a'.repeat(36)].join('_')), true);
  assert.equal(U.looksSecret('把 remote/flow.js:240 改一下'), false);
  assert.equal(U.histStep(3, -1, 'up'), 0);
  assert.equal(U.histStep(3, 2, 'up'), 2, '到最早停住');
  assert.equal(U.histStep(3, 0, 'down'), -1, '越过最近一条回到空框');
  assert.equal(U.histStep(0, -1, 'up'), -1);
  const mem = { v: {}, getItem(k) { return this.v[k] ?? null; }, setItem(k, x) { this.v[k] = x; } };
  U.histSave('一', mem); U.histSave('二', mem);
  assert.deepEqual(plain(U.histGet(mem)), ['二', '一']);
  mem.v[U.HIST_KEY] = '坏的';
  assert.deepEqual(plain(U.histGet(mem)), []);
});

test('UX-B：整段是 /命令 才当本地命令；中间换行的参数保留，普通话、路径开头不算', () => {
  assert.deepEqual(plain(U.typedCmd('/status')), { name: 'status', arg: '' });
  assert.deepEqual(plain(U.typedCmd('  /BTW 这个报错\n怎么回事 ')), { name: 'btw', arg: '这个报错\n怎么回事' });
  assert.deepEqual(plain(U.typedCmd('/review mxabc')), { name: 'review', arg: 'mxabc' });
  assert.equal(U.typedCmd('看一下 /status'), null);
  assert.equal(U.typedCmd('/home/dev/x 下面的文件'), null);
  assert.equal(U.typedCmd('/'), null);
  assert.equal(U.typedCmd(''), null);
});

test('⑥b 目录：查询串只带有值的；计数按类 / 种类 / 官方社区相加', () => {
  assert.equal(U.catQuery({}), 'sort=default&limit=60');
  assert.equal(U.catQuery({ cat: 'finance', kind: 'set', side: 'community', sort: 'hot', q: ' 支付 ', offset: 60 }), 'cat=finance&kind=set&side=community&sort=hot&q=%E6%94%AF%E4%BB%98&offset=60&limit=60');
  assert.equal(U.catQuery({ kind: 'all', offset: 0 }), 'sort=default&limit=60');
  const counts = { dev: { mcp: { official: 3, community: 5 }, skill: { official: 1, community: 2 }, set: { official: 0, community: 1 } }, maps: { mcp: { official: 2, community: 0 } } };
  assert.equal(U.catCount(counts, 'dev', 'all', ''), 12);
  assert.equal(U.catCount(counts, 'dev', 'mcp', 'official'), 3);
  assert.equal(U.catCount(counts, '', 'mcp', 'official'), 5);
  assert.equal(U.catCount(counts, 'maps', 'skill', ''), 0);
  assert.equal(U.catCount(null, '', 'all', ''), 0);
  // 套装挂多个分类时各类相加会重复数：服务端给了不重复的 all，「全部」用它，单个分类照旧
  const all = { mcp: { official: 4, community: 5 }, skill: { official: 1, community: 2 }, set: { official: 0, community: 1 } };
  assert.equal(U.catCount(counts, '', 'all', '', all), 13);
  assert.equal(U.catCount(counts, '', 'mcp', 'official', all), 4);
  assert.equal(U.catCount(counts, 'dev', 'all', '', all), 12);
});

test('⑥b 目录：徽标——官方 / 热门 / 专业精选三选一，要登录 / 密钥 / Cookie / 未核对 / 数据不全叠加', () => {
  const t = (it) => plain(U.catBadges(it)).map((b) => b[1]);
  assert.deepEqual(t({ channel: 'official', setup: { needsLogin: true }, flags: ['unverifiedTools'] }), ['官方', '要登录', '工具列表未核对']);
  assert.deepEqual(t({ channel: 'popular', envKeys: ['X_KEY'] }), ['热门', '要密钥']);
  assert.deepEqual(t({ channel: 'pro', proReasons: ['厂商维护'], flags: ['cookie'], scores: { imputed: true } }), ['专业精选', '读 Cookie', '数据不全']);
  assert.equal(plain(U.catBadges({ channel: 'pro', proReasons: ['厂商维护', '下载量高'] }))[0][2], '厂商维护；下载量高');
  assert.deepEqual(t({ channel: 'popular', status: 'notRecommended', reason: '仓库已归档' }), ['热门', '不推荐']);
});

test('⑥b 图标：出品方取 GitHub 头像；没仓库的用首字 + 按出品方定的底色；种类分四种', () => {
  const i = (it) => plain(U.iconInfo(it));
  const pw = i({ kind: 'mcp', transport: 'stdio', title: 'Playwright', repo: 'microsoft/playwright-mcp' });
  assert.deepEqual(pw, { src: 'https://github.com/microsoft.png?size=72', text: 'Pl', hue: pw.hue, kind: 'mcp' });
  // 控制面缓存了头像就用缓存（不再连 GitHub）；缓存里类型或内容不对的不用
  const item = { kind: 'mcp', title: 'Playwright', repo: 'Microsoft/playwright-mcp' };
  assert.equal(U.iconInfo(item, { microsoft: { type: 'image/png', data: 'iVBORw0KGgo=' } }).src, 'data:image/png;base64,iVBORw0KGgo=');
  for (const bad of [{ type: 'image/svg+xml', data: 'PHN2Zz4=' }, { type: 'image/png', data: '"><script>' }, { type: 'image/png' }, null])
    assert.equal(U.iconInfo(item, { microsoft: bad }).src, 'https://github.com/Microsoft.png?size=72');
  assert.equal(U.iconInfo(item, { other: { type: 'image/png', data: 'iVBORw0KGgo=' } }).src, 'https://github.com/Microsoft.png?size=72');
  assert.equal(U.iconInfo({ ...item, repo: 'constructor/x' }, {}).src, 'https://github.com/constructor.png?size=72');
  assert.ok(Number.isInteger(pw.hue) && pw.hue >= 0 && pw.hue < 360);
  assert.equal(i({ title: 'Azure', repo: 'https://github.com/Microsoft/mcp' }).hue, pw.hue, '同一个出品方（不分大小写）底色一样');
  assert.equal(i({ name: 'sentry', catalog: { repo: 'getsentry/sentry-mcp' } }).src, 'https://github.com/getsentry.png?size=72', '对照表的行从目录条目里拿仓库');
  // 出品方名字不像 GitHub 账号的，一律不拼头像地址
  for (const repo of ['../evil/x', 'a b/c', 'x?y=1/z', '-bad/x', '', 'gitlab.com/a/b']) assert.equal(i({ title: 'X', repo }).src, '', repo);
  // 没仓库：npm 的 @组织、远程地址的主名各当出品方（只定底色，不拼头像）
  assert.deepEqual(plain(U.iconOwner({ args: ['-y', '@upstash/context7-mcp@1.0.0'] })), { gh: '', key: 'upstash' });
  assert.deepEqual(plain(U.iconOwner({ url: 'https://mcp.vercel.com/' })), { gh: '', key: 'vercel' });
  assert.deepEqual(plain(U.iconOwner({ url: 'https://mcp.linear.app/sse' })), { gh: '', key: 'linear' });
  assert.deepEqual(plain(U.iconOwner({ url: 'https://bigquery.googleapis.com/mcp' })), { gh: '', key: 'googleapis' });
  assert.deepEqual(plain(U.iconOwner({ name: 'Local Thing' })), { gh: '', key: 'local thing' });
  const mono = (t) => U.monogram({ title: t });
  assert.deepEqual(['Google BigQuery', '腾讯云开发 CloudBase', 'AWS 资源操作', 'github', 'Kubernetes（社区版）', '@upstash/context7', ''].map(mono), ['GB', '腾', 'AW', 'Gi', 'Ku', 'UC', '?']);
  assert.equal(U.monogram({ name: 'playwright' }), 'Pl');
  assert.deepEqual([{ kind: 'set' }, { kind: 'skill' }, { kind: 'mcp', transport: 'http' }, { kind: 'mcp', transport: 'stdio' }, {}].map(U.iconKind), ['set', 'skill', 'remote', 'mcp', 'mcp']);
  assert.deepEqual(Object.keys(plain(U.KIND_NAME)).sort(), ['mcp', 'remote', 'set', 'skill']);
});

test('⑥b 目录：最近更新一句话；对照表目录状态的优先级', () => {
  assert.equal(U.changeText({ added: [{}, {}], delisted: [{ level: 'malicious' }], upgraded: [{}] }), '新增 2、下架 1（含恶意）、升级 1');
  assert.equal(U.changeText({ delisted: [{ level: '严重·其他' }, { level: '严重·恶意' }] }), '下架 2（含恶意）'); // 服务端给的是中文级别
  assert.equal(U.changeText({ delisted: [{ level: '严重·其他' }] }), '下架 1');
  assert.equal(U.changeText({}), '没有变化');
  assert.equal(U.rowCatState({ quarantine: { advisory: 'MAL-2026-1' }, catalog: { status: 'delisted' } }).t, '已停用（恶意）');
  assert.equal(U.rowCatState({ catalog: { status: 'delisted', reason: '仓库转手' } }).act, 'remove');
  assert.equal(U.rowCatState({ catalog: { status: 'notRecommended', replaceWith: { id: 'dbhub' } } }).act, 'swap');
  assert.equal(U.rowCatState({ pin: '1.0.0', catalog: { status: 'listed', latestPin: '1.1.0' } }).tip, '1.0.0 → 1.1.0');
  assert.equal(U.rowCatState({ pin: '1.1.0', catalog: { status: 'listed', latestPin: '1.1.0' } }), null);
  assert.equal(U.rowCatState({ name: '手装的' }), null);
});

test('⑥c 目录：收录标准分组、旧版本公告提示、手动下架和没过体检的说法、新徽标', () => {
  const G = plain(U.policyGroups([{ id: 'A1', group: 'anomaly', title: '恶意' }, { id: 'H1', group: 'hard', title: '没归档' }, { id: 'X1', group: '新的组' }, { id: '' }, null, { id: 'H2', group: 'hard' }]));
  assert.deepEqual(G.map((g) => [g.id, g.rules.map((r) => r.id)]), [['hard', ['H1', 'H2']], ['anomaly', ['A1']], ['other', ['X1']]]); // 固定顺序，空组不出，不认识的放最后
  assert.deepEqual(plain(U.policyGroups(null)), []);
  assert.equal(U.advisoryText({}), '');
  assert.equal(U.advisoryText({ advisories: [{ pin: '1.0.0' }] }), ''); // 没有公告号的不算
  const t = U.advisoryText({ advisories: [{ advisory: 'MAL-2026-1', pin: '1.0.0' }, { advisory: 'MAL-2026-1', pin: '1.0.1' }] });
  assert.match(t, /旧版本 1\.0\.0、1\.0\.1 有恶意公告（MAL-2026-1）/);
  assert.match(t, /目录锁定的版本不受影响/);
  assert.equal(U.delistText({ title: '甲', reason: '仓库转手' }), '下架「甲」：仓库转手');
  assert.equal(U.delistText({ title: '甲', reason: '不好用', by: 'owner' }), '下架「甲」：不好用（手动下架）');
  assert.equal(U.changeText({ rejected: [{}, {}], policy: { from: 1, to: 2 } }), '没过体检 2、收录标准更新');
  const names = (it) => plain(U.catBadges(it)).map((b) => b[1]);
  assert.deepEqual(names({ channel: 'nominated' }), ['提名收录']);
  assert.deepEqual(names({ channel: 'nominated', scope: 'own', flags: ['unprobed'] }), ['自己加的', '没试跑过']);
  assert.deepEqual(names({ channel: 'popular', status: 'delisted', reason: '手动下架' }), ['热门', '已下架']);
  assert.deepEqual([null, { name: '' }, { name: 'w1', online: false, capable: true }, { name: 'w1', online: true, capable: false }, { name: 'w1', online: true, capable: true }].map((p) => U.probeText(p).warn), [true, true, true, true, false]);
  assert.match(U.probeText({ name: 'w1', online: true, capable: true }).text, /先在「w1」的沙箱里试跑/);
  assert.match(U.probeText(null).text, /还没指定试跑机器/);
  // 立即刷新这一行：在跑时不给按钮（running），上次失败带原因
  assert.deepEqual(plain(U.refreshText({ running: true, startedAt: 1 })), { text: '正在按收录标准重查目录，一般要几分钟，跑完会提示。', warn: false, running: true });
  assert.deepEqual([U.refreshText({ running: false, last: { ok: false, error: '写盘失败' } }).text, U.refreshText({ running: false, last: { ok: false } }).warn], ['上次刷新没跑完：写盘失败。', true]);
  assert.equal(U.refreshText({ running: false, last: { ok: true } }).warn, false);
  assert.equal(U.refreshText(null).running, false);
  // 回环目录跟不跟 VPS 走：旧服务端不回 upstream 就不显示；没接给「怎么接」；接了带上次同步时间
  assert.deepEqual([U.syncText(null), U.syncText({}), U.syncText({ upstream: 'yes' })], [null, null, null]);
  assert.deepEqual(plain(U.syncText({ upstream: false })), { text: '这台回环没接 VPS 的公共目录：目录不会自动刷新，只随回环更新变。', warn: true, howto: true });
  const synced = U.syncText({ upstream: true, pulledAt: 5 }, (t) => 'T' + t);
  assert.deepEqual([synced.warn, synced.howto], [false, false]);
  assert.match(synced.text, /跟着 VPS 每天凌晨 3 点的刷新走.*（上次同步 T5）.*「服务器」页点「立即刷新」/);
  assert.match(U.syncText({ upstream: true }).text, /（还没同步过）/);
  // 脚本命中等人看：只提示去 VPS 控制台窗口处理；没有、不是整数（旧服务端不回）都不提
  assert.match(U.syncText({ upstream: true, scanPending: 3 }).text, /有 3 条因脚本命中在等人看.*签「已看」/);
  for (const n of [0, undefined, '3', 1.5]) assert.doesNotMatch(U.syncText({ upstream: true, scanPending: n }).text, /脚本命中/);
});

test('⑥c 提名：范围进查询串、提名状态的说法、体检结果排序和总结、各框条数', () => {
  assert.equal(U.catQuery({ cat: 'dev', scope: 'own' }), 'cat=dev&scope=own&sort=default&limit=60');
  assert.ok(!U.catQuery({ cat: 'dev', scope: 'all' }).includes('scope')); // 「全部」不带参数，旧服务端回包形状不变
  const say = (n) => plain(U.nomState(n)).slice(0, 2);
  assert.deepEqual(say({ status: 'queued' }), ['dim', '排队中']);
  assert.deepEqual(say({ status: 'failed', reason: '锁定版本发布未满 7 天' }), ['warn', '没通过']);
  assert.equal(U.nomState({ status: 'failed', reason: '锁定版本发布未满 7 天' })[2], '锁定版本发布未满 7 天');
  assert.deepEqual(say({ status: 'waiting' }), ['pro', '已加入我的目录']);
  assert.match(U.nomState({ status: 'waiting' })[2], /等维护者看/);
  assert.deepEqual(say({ status: 'approved' }), ['off', '已收进公共目录']);
  assert.match(U.nomState({ status: 'declined', entryId: 'own:x', reason: '太小众' })[2], /公共目录没收：太小众/);
  // 提名的东西公共目录本来就有：上架着的直接指过去，下架着的说清楚装不了，都不说「已加入我的目录」
  assert.deepEqual(say({ status: 'approved', publicId: 'filesystem', reason: '公共目录已有' }), ['off', '公共目录已有']);
  assert.deepEqual(plain(U.nomState({ status: 'declined', publicId: 'filesystem', reason: '公共目录已有（已下架）' })), ['warn', '公共目录已有，但现在装不了', '公共目录已有（已下架）']);
  assert.deepEqual([{ status: 'approved', publicId: 'nom-1', entryId: 'own:x' }, { status: 'waiting', entryId: 'own:x', publicId: 'p' }, { status: 'declined', publicId: 'filesystem' }, { status: 'failed', entryId: 'own:x' }, { status: 'declined', entryId: 'own:x' }].map(U.nomOpenId),
    ['nom-1', 'own:x', '', '', 'own:x']);
  assert.deepEqual(['queued', 'checking', 'failed', 'passed', 'waiting', 'approved', 'declined'].map((status) => [U.nomDone({ status }), U.nomPassed({ status })]),
    [[false, false], [false, false], [true, false], [true, true], [true, true], [true, true], [true, true]]);
  const checks = [{ rule: 'H-LIVE', ok: true }, { rule: 'H-AGE', ok: false, detail: '才发布 3 天' }, null, { ok: true }, { rule: 'H-SAFE', ok: 'yes' }];
  assert.deepEqual(plain(U.checkRows(checks)).map((c) => [c.rule, c.ok]), [['H-AGE', false], ['H-SAFE', false], ['H-LIVE', true]]); // 没过的在前；ok 不是 true 一律算没过
  assert.equal(U.checkSummary(checks), '体检 3 项，2 项没过');
  assert.equal(U.checkSummary([{ rule: 'H-LIVE', ok: true }]), '体检 1 项全过');
  assert.equal(U.checkSummary(null), '');
  assert.deepEqual(plain(U.nomCounts({ mine: 2, review: 1, reports: -3 })), { mine: 2, review: 1, reports: 0 });
  assert.deepEqual(plain(U.nomCounts({ counts: { review: 4 } })), { mine: 0, review: 4, reports: 0 });
  assert.deepEqual(plain(U.nomCounts(null)), { mine: 0, review: 0, reports: 0 });
});

// ---- CM：Code / Flow 两种模式（docs/acceptance/code-mode-cm.md §1、§2、§4、§5）----
const kvStore = (init = {}) => { const m = new Map(Object.entries(init)); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), m }; };

test('CM 模式记忆：第一次打开进 Code，之后记住上次；用 lp.appMode，不碰 loop-task 的 lp.mode', () => {
  assert.equal(U.APP_KEY, 'lp.appMode');
  const st = kvStore({ 'lp.mode': 'task' });
  assert.equal(U.appModeGet(st), 'code');
  assert.equal(U.appModeSet('flow', st), true);
  assert.equal(U.appModeGet(st), 'flow');
  assert.equal(st.m.get('lp.mode'), 'task');
  assert.equal(U.appModeSet('chat', st), false, '只认 code / flow');
  assert.equal(U.appModeGet(kvStore({ 'lp.appMode': '乱写' })), 'code');
  const broken = { getItem() { throw new Error('禁用存储'); }, setItem() { throw new Error('禁用存储'); } };
  assert.equal(U.appModeGet(broken), 'code');
  assert.equal(U.appModeSet('flow', broken), false);
  assert.deepEqual(plain(U.MODE_NAME), { code: 'Code', flow: 'Flow' });
  assert.match(U.MODE_TIP.flow, /派单/);
});

test('CM 引导：只在 Code 模式、没看过时弹一次', () => {
  const st = kvStore();
  assert.equal(U.guideDue('flow', st), false);
  assert.equal(U.guideDue('code', st), true);
  U.guideDone(st);
  assert.equal(U.guideDue('code', st), false);
  assert.equal(U.GUIDE_STEPS.length, 3);
  assert.match(U.GUIDE_STEPS[0], /AI 账号.*登录/);
  assert.match(U.GUIDE_STEPS[1], /文件夹/);
  assert.match(U.GUIDE_STEPS[2], /说一句.*示范/);
  assert.doesNotMatch(JSON.stringify(plain(U.GUIDE_STEPS)), /节点|撤销|git/i);
});

test('N1 ④d Code 空白页 4 颗示范胶囊：摸清文件夹 / 整理文档或重命名 / 处理素材 / 定位报错，都是人话', () => {
  assert.deepEqual(plain(U.CODE_EXAMPLES.map(([t]) => t)), ['摸清这个文件夹', '整理文档或重命名', '处理素材', '定位报错']);
  for (const [, p] of U.CODE_EXAMPLES) { assert.ok(p.length > 10); assert.doesNotMatch(p, /git|仓库|节点|验收/); }
  assert.doesNotMatch(U.MODE_TIP.code, /写代码/);
});

test('CM 左栏：新建 / 搜索 / 定时任务 / 技能与工具（跟 Flow 同名），没有 Artifacts、值班、会议', () => {
  assert.deepEqual(plain(U.CODE_NAV.map((n) => n.name)), ['新建', '搜索', '定时任务', '技能与工具']);
  assert.ok(!JSON.stringify(plain(U.CODE_NAV)).match(/Artifacts|值班|会议/));
});

test('CM 环境列表：本机在前，节点在线优先；登了云端账号又没有 Linux 节点时才提示 VPS 还没接', () => {
  const ids = (rows) => plain(rows.map((r) => r.id));
  assert.deepEqual(ids(U.envRows(null)), ['local'], '纯本机用户不提示 VPS');
  assert.deepEqual(ids(U.envRows(null, { cloud: true })), ['local', 'vps-missing']);
  const rows = U.envRows([
    { name: 'local-pc', online: true, platform: 'win32' }, { name: 'vps', online: true, platform: 'linux' },
    { name: 'b-off', online: false, platform: 'win32' }, { name: 'a-on', online: true, platform: 'win32' },
  ], { cloud: true });
  assert.deepEqual(ids(rows), ['local', 'node:a-on', 'node:b-off', 'vps-missing'], '内置 vps 名字不算节点，本机节点不重复列');
  assert.match(rows[2].sub, /离线/); assert.equal(rows[2].on, false);
  const withLinux = U.envRows([{ name: 'flow-worker-01', online: true, platform: 'linux' }], { cloud: true });
  assert.deepEqual(ids(withLinux), ['local', 'node:flow-worker-01']);
  assert.match(withLinux[1].sub, /Linux/);
});

test('CM 右栏入口菜单与快捷键：更改 Ctrl+Shift+D、文件 Ctrl+Shift+F、侧边对话 Ctrl+;，不放 Artifacts', () => {
  assert.deepEqual(plain(U.CODE_PANEL.map((p) => p.name)), ['更改', '文件', '侧边对话', '后台任务']);
  const k = (o) => ({ ctrlKey: true, shiftKey: false, altKey: false, metaKey: false, ...o });
  assert.equal(U.codePanelKey(k({ shiftKey: true, key: 'D' })), 'changes');
  assert.equal(U.codePanelKey(k({ shiftKey: true, key: 'f' })), 'files');
  assert.equal(U.codePanelKey(k({ key: ';' })), 'side');
  assert.equal(U.codePanelKey(k({ key: 'x', code: 'Semicolon' })), 'side', '别的键盘布局按物理键认');
  assert.equal(U.codePanelKey(k({ ctrlKey: false, key: ';' })), '');
  assert.equal(U.codePanelKey(k({ altKey: true, shiftKey: true, key: 'd' })), '');
  assert.equal(U.codePanelKey(null), '');
});

test('CM 右上角两块面板：没会话时都不出现；有会话默认收起，开合按本机记录', () => {
  assert.deepEqual(plain(U.codePanels(false, kvStore({ 'lp.codeAct': '1', 'lp.codeSide': '1' }))), { act: false, side: false, buttons: false });
  assert.deepEqual(plain(U.codePanels(true, kvStore())), { act: false, side: false, buttons: true });
  assert.deepEqual(plain(U.codePanels(true, kvStore({ 'lp.codeSide': '1' }))), { act: false, side: true, buttons: true });
  const k = (o) => ({ ctrlKey: true, shiftKey: false, altKey: false, metaKey: false, ...o });
  assert.equal(U.codePanelKey(k({ key: '.' })), 'toggle', 'Ctrl+. 显示 / 收起侧面板');
});

test('CM 模型胶囊：模型 + 强度，没指定写「某家 默认」', () => {
  assert.equal(U.codeModelLabel('Claude', '', ''), 'Claude 默认');
  const s = U.codeModelLabel('Claude', 'claude-opus-5-5', 'medium');
  assert.ok(s.endsWith(' ' + U.effName('medium')), s);
  assert.ok(!s.includes('默认'));
});

test('CM Claude 模型清单：CLI 不报清单时用 FC_MODELS，去掉「账号默认」空项，每个模型可选 low…max 强度', () => {
  const L = plain(U.claudeModels([['', '模型：账号默认'], ['claude-opus-5-5', 'Opus 5.5'], ['claude-haiku-5-5', 'Haiku 5.5（快、省）']]));
  assert.deepEqual(L.map((m) => m.id), ['claude-opus-5-5', 'claude-haiku-5-5']);
  assert.equal(L[1].name, 'Haiku 5.5');
  assert.equal(L[1].note, '快、省');
  assert.deepEqual(L[0].efforts, ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.deepEqual(plain(U.claudeModels(null)), []);
});

test('AX 批 A2：定时任务图标空态收敛——没关联不显示，绿 / 橙 / 红按状态', () => {
  assert.equal(U.schedMark(null), null, '没关联（或读不到）不放灰色占位');
  assert.equal(U.schedMark({}), null);
  const on = U.schedMark({ id: 's1', title: '每日巡检', on: true, fails: 0, lastSt: 'done' });
  assert.equal(on.tone, 'on');
  assert.match(on.tip, /由定时任务「每日巡检」创建 · 启用中/);
  assert.equal(U.schedMark({ id: 's1', title: 'x', on: false, fails: 0 }).tone, 'off');
  assert.equal(U.schedMark({ id: 's1', title: 'x', on: true, fails: 1, lastSt: 'failed' }).tone, 'bad');
  assert.equal(U.schedMark({ id: 's1', title: 'x', on: true, fails: 0, lastSt: 'check-red' }).tone, 'bad');
  const auto = U.schedMark({ id: 's1', title: 'x', on: false, fails: 3 });
  assert.equal(auto.tone, 'bad');
  assert.match(auto.tip, /连续失败已自动关闭/);
  assert.match(U.schedMark({ id: 's9', on: true }).tip, /「s9」/, '没标题用 id');
  const fmt = (t) => 'T' + t;
  assert.equal(U.schedMark({ id: 's1', title: 'x', on: true, next: 5 }, fmt).tip, '由定时任务「x」创建 · 启用中 · 下次 T5');
  assert.match(U.schedMark({ id: 's1', title: 'x', on: true, fails: 1, next: 5 }, fmt).tip, /上次出错 · 下次 T5$/, '出过错但还开着：照样写下次');
  assert.doesNotMatch(U.schedMark({ id: 's1', title: 'x', on: false, next: 5 }, fmt).tip, /下次/, '暂停了不写下次');
  assert.doesNotMatch(U.schedMark({ id: 's1', title: 'x', on: true }, fmt).tip, /下次/, '没有 next 不写');
  assert.doesNotMatch(U.schedMark({ id: 's1', title: 'x', on: true, next: 5 }).tip, /下次/, '没给格式化函数不写');
});

test('模型菜单「思考强度」二级菜单的几行：模型默认带推荐、最高档带更耗额度、从低到高', () => {
  const R = plain(U.effRows(['max', 'low', 'xhigh', 'medium', 'high']));
  assert.deepEqual(R.map((r) => r.v), ['', 'low', 'medium', 'high', 'xhigh', 'max']);
  assert.deepEqual(R.map((r) => r.name), ['模型默认', '低', '中等', '高', '超高', '最高']);
  assert.equal(R[0].badge, '推荐');
  assert.equal(R[5].warn, '更耗额度');
  assert.equal(R[4].warn, undefined, '只在最高档提醒');
  assert.deepEqual(plain(U.effRows([])).map((r) => r.v), [''], '没有可选档也留「模型默认」');
  assert.equal(U.effName('none'), '不思考');
});

test('AX 批 A1：草稿箱行——主控对话用 messageKey / t 当 expect，Code 会话用 qid，旧接口只有字符串也能显示', () => {
  const chat = plain(U.draftRows([{ text: '甲', t: 11, messageKey: 'mk1', attachments: [{ id: 'a' }, { id: 'b' }], model: 'opus', effort: 'high' }, { text: '乙', t: 12 }]));
  assert.deepEqual(chat.map((r) => r.key), ['mk1', '12']);
  assert.equal(chat[0].att, 2);
  assert.equal(chat[0].effort, 'high');
  assert.equal(chat[1].att, 0);
  const code = plain(U.draftRows([{ qid: 'q1', text: '丙', t: 3, messageKey: 'mk' }]));
  assert.equal(code[0].key, 'q1', 'Code 会话优先 qid');
  const old = plain(U.draftRows(undefined, ['只有字']));
  assert.equal(old[0].text, '只有字');
  assert.equal(old[0].key, undefined, '没有标识就不带 expect');
  assert.deepEqual(plain(U.draftRows(null, null)), []);
});

test('附件大小：草稿箱累计图片字节，大小写成 B / KB / MB；停用的插件格显示「已停用」', () => {
  const r = plain(U.draftRows([{ qid: 'q', text: '图', images: [{ size: 2048 }, { size: 1024 }, {}] }]));
  assert.equal(r[0].img, 3);
  assert.equal(r[0].imgBytes, 3072);
  assert.equal(U.byteText(0), '');
  assert.equal(U.byteText(undefined), '');
  assert.equal(U.byteText(512), '512 B');
  assert.equal(U.byteText(1536), '1.5 KB');
  assert.equal(U.byteText(200 * 1024), '200 KB');
  assert.equal(U.byteText(3 * 1024 * 1024), '3.0 MB');
  assert.equal(U.toolCell({ status: 'off' }).t, '已停用');
  assert.equal(U.toolCell({ status: 'off' }).act, 'open');
  assert.match(U.toolSub({ kind: 'plugin', name: 'demo@market' }), /Claude 插件 · 来自 market/);
});

test('AX 批 A1：草稿箱调序——本地挪动与后端 queue-move 同语义；拖放落点换算；Alt+↑/↓ 到头不动', () => {
  assert.deepEqual(plain(U.draftMove(['a', 'b', 'c', 'd'], 0, 2)), ['b', 'c', 'a', 'd']);
  assert.deepEqual(plain(U.draftMove(['a', 'b', 'c'], 2, 0)), ['c', 'a', 'b']);
  assert.deepEqual(plain(U.draftMove(['a', 'b'], 0, 5)), ['a', 'b'], '越界不动');
  // 拖第 0 行到第 2 行下半 → 落在 c 后面
  assert.equal(U.draftDrop(0, 2, false, 4), 2);
  assert.equal(U.draftDrop(0, 2, true, 4), 1, '第 2 行上半 → 插在 c 前面');
  assert.equal(U.draftDrop(3, 0, true, 4), 0);
  assert.equal(U.draftDrop(1, 1, true, 4), -1, '拖回原处不发请求');
  assert.equal(U.draftDrop(1, 0, false, 4), -1, '第 0 行下半就是原位');
  assert.equal(U.draftDrop(0, 3, false, 4), 3, '拖到最后');
  assert.equal(U.draftDrop(0, 9, false, 4), -1, '越界不动');
  const k = (key, o) => ({ key, altKey: true, ctrlKey: false, metaKey: false, shiftKey: false, ...o });
  assert.equal(U.draftKeyMove(k('ArrowUp'), 1, 3), 0);
  assert.equal(U.draftKeyMove(k('ArrowDown'), 1, 3), 2);
  assert.equal(U.draftKeyMove(k('ArrowUp'), 0, 3), -1, '第一行再往上不动');
  assert.equal(U.draftKeyMove(k('ArrowDown'), 2, 3), -1);
  assert.equal(U.draftKeyMove(k('ArrowDown', { altKey: false }), 0, 3), -1, '要按住 Alt');
  assert.equal(U.draftKeyMove(k('ArrowDown', { ctrlKey: true }), 0, 3), -1);
});

test('AX 批 A1：草稿箱模式与「立即发送」确认——没在跑不问；勾了不再问就不问', () => {
  assert.equal(U.draftMode(true), 'manual');
  assert.equal(U.draftMode(false), 'auto');
  assert.match(U.DRAFT_MODE.manual.tip, /立即发送/);
  const mem = new Map();
  const st = { getItem: (k) => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => mem.set(k, String(v)) };
  assert.equal(U.draftAskDue(false, st), false, '没在跑：不会停掉什么，直接发');
  assert.equal(U.draftAskDue(true, st), true);
  U.draftAskOff(st);
  assert.equal(U.draftAskDue(true, st), false);
  const bad = { getItem: () => { throw new Error('x'); }, setItem: () => { throw new Error('x'); } };
  assert.equal(U.draftAskDue(true, bad), true, '读不到存储就照常问');
});

test('AX 批 A4：报障上下文——按当前页定 route 和默认模块；打开 / 提交两次的路由都带上，单号以提交时为准，空的不发', () => {
  assert.deepEqual(plain(U.bugRoute({ app: 'flow', mode: 'task', job: 'j1' })), { route: 'job', job: 'j1' });
  assert.deepEqual(plain(U.bugRoute({ app: 'flow', mode: 'chat', chat: 'c1' })), { route: 'chat', chat: 'c1' });
  assert.deepEqual(plain(U.bugRoute({ app: 'code', mode: 'chat', chat: 'c1' })), { route: 'code' }, 'Code 模式优先');
  assert.deepEqual(plain(U.bugRoute({ app: 'flow', mode: '', nav: 'board' })), { route: 'job' });
  assert.deepEqual(plain(U.bugRoute({ app: 'flow', mode: 'sched' })), { route: 'sched' });
  assert.deepEqual(plain(U.bugRoute({ app: 'flow', page: 'settings' })), { route: '' }, '设置页：不猜模块');
  assert.deepEqual(plain(U.bugRoute(null)), { route: '' });
  assert.equal(U.bugModule({ route: 'chat' }), 'chat');
  assert.equal(U.bugModule({ route: '' }), '');
  assert.equal(U.bugModule({ route: '乱写' }), '');
  const q = plain(U.bugQuery({ route: 'chat', chat: 'c1' }, { route: 'job', job: 'j9' }, 'node'));
  assert.deepEqual(q, { route: 'chat', route_submit: 'job', module: 'node', job: 'j9', chat: 'c1' });
  assert.deepEqual(plain(U.bugQuery({ route: 'job', job: 'j1' }, { route: 'job', job: 'j2' }, '')), { route: 'job', route_submit: 'job', job: 'j2' }, '换了单：用提交时那一单');
  assert.deepEqual(plain(U.bugQuery({ route: '' }, { route: '' }, '')), {}, '全空：只要全局信息');
  assert.deepEqual(plain(U.bugQuery(null, null, 'secret')), {}, '模块不在清单里不发');
  assert.equal(U.bugSize('ab'), '2 B');
  assert.equal(U.bugSize('中'.repeat(1000)), '2.9 KB');
});

test('AX 批 A3：队伍身份色——分配后不变；增删、重排别的成员不影响已分配的；移除后色位给新成员；色不够时平摊', () => {
  const { tvIdColors, TV_ID_N } = require('../../local/public/teamview.js');
  const a = tvIdColors({}, ['lead', 'codex', 'agy']);
  assert.deepEqual(a, { lead: 0, codex: 1, agy: 2 });
  assert.deepEqual(tvIdColors(a, ['agy', 'lead', 'codex']), a, '重排不变');
  const b = tvIdColors(a, ['lead', 'agy', 'claude']);
  assert.equal(b.lead, 0); assert.equal(b.agy, 2, '别人走了，自己的不变');
  assert.equal(b.claude, 1, '新成员拿走的是刚释放的色位');
  assert.equal('codex' in b, false);
  const c = tvIdColors(b, ['lead', 'agy', 'claude', 'opencode']);
  assert.deepEqual({ lead: c.lead, agy: c.agy, claude: c.claude }, { lead: 0, agy: 2, claude: 1 }, '再加人不动已分配的');
  assert.equal(c.opencode, 3);
  assert.deepEqual(tvIdColors({ x: 99, y: 'z', lead: 0, dup: 0 }, ['x', 'y', 'lead', 'dup']), { lead: 0, x: 1, y: 2, dup: 3 }, '存坏的、重复的色位重新分');
  const many = tvIdColors({}, Array.from({ length: TV_ID_N + 3 }, (_, i) => 'm' + i));
  const count = Object.values(many).reduce((m, v) => (m[v] = (m[v] || 0) + 1, m), {});
  assert.ok(Object.values(count).every((n) => n <= 2), '色不够时平摊');
  assert.deepEqual(tvIdColors(null, ['', null, 'a', 'a']), { a: 0 });
});

test('#97 Code 界面：权限档兼容老存法 edits；caps 说这家用不了 / 不支持这一档就灰掉并给原因', () => {
  assert.deepEqual(plain(U.CODE_PERMS.map((p) => p.id)), ['ask', 'auto-edit', 'auto', 'plan']);
  assert.equal(U.codePermId('edits'), 'auto-edit');
  assert.equal(U.codePermId('bypass'), 'ask', '没有「全部放开」这一档');
  assert.equal(U.codePermId('plan'), 'plan');
  const caps = { executors: [
    { id: 'claude', available: true, permModes: { ask: { supported: true }, plan: { supported: true } } },
    { id: 'agy', available: true, permModes: { plan: { supported: false, why: '反重力没有计划档' } } },
    { id: 'codex', available: false, unavailableReason: '没装 codex' },
  ] };
  assert.deepEqual(plain(U.codePermCap(caps, 'claude', 'plan')), { ok: true, why: '' });
  assert.deepEqual(plain(U.codePermCap(caps, 'agy', 'plan')), { ok: false, why: '反重力没有计划档' });
  assert.deepEqual(plain(U.codePermCap(caps, 'codex', 'ask')), { ok: false, why: '没装 codex' });
  assert.deepEqual(plain(U.codePermCap(null, 'agy', 'plan')), { ok: true, why: '' }, 'caps 还没读到先不拦，后端会再校验');
});

test('#97 Code 界面：会话状态——等你批准 / 回答 / 看计划算「需要你处理」，目录没了灰掉，其余按 status', () => {
  assert.deepEqual(plain(U.codeState({ hasPendingApproval: true, running: true })), { text: '等你批准', dot: 'wait', need: true });
  assert.equal(U.codeState({ hasPendingQuestion: true }).text, '等你回答');
  assert.equal(U.codeState({ hasPendingPlan: true }).need, true);
  assert.deepEqual(plain(U.codeState({ dirMissing: true, dirStatus: '目录被删了' })), { text: '目录被删了', dot: 'off', need: false });
  assert.equal(U.codeState({ status: 'interrupted' }).dot, 'bad');
  assert.equal(U.codeState({ running: true }).dot, 'run');
  assert.deepEqual(plain(U.codeState({ status: 'idle' })), { text: '', dot: 'ok', need: false });
  assert.deepEqual(['completed', 'in_progress', 'inProgress', 'pending', ''].map(U.codeTodoMark), ['done', 'doing', 'doing', 'todo', 'todo']);
});

test('#97 Code 界面：对话流按轮分块——你那句带着这一轮；只拿到后半段消息时不把看不见开头的老轮次补到末尾；刚发出还没回复的那轮补上', () => {
  const turns = [{ n: 1, userMsgN: 1 }, { n: 2, userMsgN: 4 }, { n: 3, userMsgN: 7 }];
  const msgs = [
    { n: 1, role: 'user', text: 'a' }, { n: 2, role: 'assistant', turnN: 1 }, { n: 3, role: 'sys', text: '提示' },
    { n: 4, role: 'user', text: 'b' }, { n: 5, role: 'qa', turnN: 2 }, { n: 6, role: 'assistant', turnN: 2 },
  ];
  const B = U.codeTimeline(msgs, turns);
  assert.deepEqual(plain(B.map((b) => (b.kind === 'turn' ? 't' + b.turn.n + ':' + (b.user ? b.user.n : '-') + ':' + b.items.map((m) => m.n).join(',') : 'm' + b.msg.n))), ['t1:1:2', 'm3', 't2:4:5,6', 't3:-:']);
  const tail = U.codeTimeline([{ n: 6, role: 'assistant', turnN: 2 }, { n: 7, role: 'user', text: 'c' }], turns);
  assert.deepEqual(plain(tail.map((b) => b.turn.n)), [2, 3], '第 1 轮的消息被 limit 截掉了：不往后补');
  assert.deepEqual(plain(U.codeTimeline([], [{ n: 1 }]).map((b) => b.turn.n)), [1]);
});

test('#97 Code 界面：上下文——有分项就用分项并标 CLI 估算；只有按类型的数就按类型；都没有只给总量和原因', () => {
  const a = U.codeCtx({ used: 50_000, max: 200_000, breakdown: [{ id: 'sys', label: '系统提示', tokens: 3000, pct: 1.5 }], breakdownSource: 'cli-estimate', updatedAt: 5 });
  assert.equal(a.pct, 25); assert.equal(a.src, 'CLI 估算'); assert.equal(a.rows[0].name, '系统提示'); assert.equal(a.at, 5);
  const b = U.codeCtx({ used: 10, max: 0, byType: { input: 6, cacheRead: 0, output: 4, thinking: 0 } });
  assert.equal(b.pct, null);
  assert.deepEqual(plain(b.rows.map((r) => r.name)), ['输入', '输出']);
  assert.equal(b.src, '按类型，CLI 报的数');
  const c = U.codeCtx({ used: 100, max: 1000, breakdown: null, byType: null, breakdownReason: '这家不报分项' });
  assert.deepEqual(plain(c.rows), []); assert.equal(c.why, '这家不报分项'); assert.equal(c.src, '');
  assert.equal(U.codeCtx(null).usedText, '');
});

test('#97 Code 侧面板标签右键：关闭 / 关其他 / 关右侧 / 全关 / 左移右移；当前标签被关掉时落到旁边那个', () => {
  const T = ['changes', 'files', 'side', 'bg'], op = (cur, id, o) => plain(U.codeTabsOp(T, cur, id, o));
  assert.deepEqual(op('files', 'files', 'close'), { tabs: ['changes', 'side', 'bg'], cur: 'side' });
  assert.deepEqual(op('bg', 'bg', 'close'), { tabs: ['changes', 'files', 'side'], cur: 'side' });
  assert.deepEqual(op('bg', 'files', 'close'), { tabs: ['changes', 'side', 'bg'], cur: 'bg' }, '关的不是当前的：当前不变');
  assert.deepEqual(op('bg', 'files', 'others'), { tabs: ['files'], cur: 'files' });
  assert.deepEqual(op('bg', 'files', 'right'), { tabs: ['changes', 'files'], cur: 'files' });
  assert.deepEqual(op('changes', 'files', 'right'), { tabs: ['changes', 'files'], cur: 'changes' });
  assert.deepEqual(op('side', 'side', 'all'), { tabs: [], cur: '' });
  assert.deepEqual(op('side', 'side', 'left'), { tabs: ['changes', 'side', 'files', 'bg'], cur: 'side' });
  assert.deepEqual(op('side', 'changes', 'left'), { tabs: T, cur: 'side' }, '最左边再左移：不动');
  assert.deepEqual(op('side', 'bg', 'rightward'), { tabs: T, cur: 'side' });
  assert.deepEqual(op('side', 'nope', 'close'), { tabs: T, cur: 'side' });
  assert.deepEqual(T, ['changes', 'files', 'side', 'bg'], '不改传进来的数组');
});

test('#97 Code 上下文分两段：占用的进彩条；自动压缩缓冲区 / 可用空间归灰的一段；延迟加载的标出来', () => {
  const G = U.codeCtxGroups([{ name: '消息', tokens: 9 }, { name: '自动压缩缓冲区', tokens: 30 }, { name: '系统工具', tokens: 5 }, { name: '可用空间', tokens: 50 }, { name: 'MCP 工具（延迟加载）', tokens: 0 }]);
  assert.deepEqual(plain(G.used.map((r) => r.name)), ['消息', '系统工具']);
  assert.deepEqual(plain(G.rest.map((r) => [r.name, r.reserve, r.deferred])), [['自动压缩缓冲区', true, false], ['可用空间', true, false], ['MCP 工具（延迟加载）', false, true]]);
  assert.deepEqual(plain(U.codeCtxGroups(null)), { used: [], rest: [] });
});

test('#97 Code 的 / 菜单（§6c）：回环动作按会话状态灰掉并写原因；CLI 命令取会话启动时报的，同名的加执行者前缀；拿不到写原因', () => {
  const none = U.codeCmds('claude', null, null, true);
  const by = (L) => Object.fromEntries(L.map((a) => [a.slash, a]));
  let A = by(none.acts);
  assert.equal(A.btw.enabled, false); assert.equal(A.btw.why, '开始会话后才能用');
  assert.equal(A.model.enabled, true); assert.equal(A.new.enabled, true);
  assert.equal(none.cli.length, 0); assert.match(none.cliWhy, /正在读/);
  const s = { running: true, terminal: true, msgs: [{ n: 1, role: 'user' }], init: { skills: [{ name: 'review', desc: '审代码' }, { name: 'model' }, { name: '/init' }, {}] } };
  const C = U.codeCmds('claude', null, s, false);
  A = by(C.acts);
  assert.equal(A.rewind.enabled, false); assert.equal(A.rewind.why, '它还在做，等这一轮结束');
  assert.equal(A.stop.enabled, true); assert.equal(A.btw.enabled, true); assert.equal(A.feedback.enabled, false);
  assert.deepEqual(plain(C.cli.map((a) => [a.slash, a.send])), [['review', '/review'], ['claude:model', '/model'], ['init', '/init']]);
  assert.equal(C.cliWhy, '');
  assert.equal(by(U.codeCmds('claude', null, { ...s, running: false }, true).acts).stop.why, '现在没有在跑的一轮');
  assert.match(U.codeCmds('claude', null, { msgs: [] }, true).cliWhy, /会话启动后/);
  assert.match(U.codeCmds('claude', null, { msgs: [], init: { skills: [] } }, true).cliWhy, /没报/);
  // §6c：会话开始前用接口回的清单；带来源标签；只能在终端用的单列、灰显；同名回环动作优先
  const list = { executor: 'claude', commands: [{ name: 'compact', src: 'cli' }, { name: 'superpowers:plan', desc: '写计划', src: 'plugin' }, { name: 'model', src: 'cli' }, { name: 'mcp__gh__pr', src: 'mcp' }], termCommands: ['doctor', 'compact'] };
  const P = U.codeCmds('claude', null, null, true, list);
  assert.deepEqual(plain(P.cli.map((a) => [a.slash, a.title])), [['compact', '这家 CLI 的命令'], ['superpowers:plan', '插件 · 写计划'], ['claude:model', '这家 CLI 的命令'], ['mcp__gh__pr', 'MCP 提示词 · 这家 CLI 的命令']]);
  assert.deepEqual(plain(P.term.map((a) => [a.slash, a.enabled])), [['doctor', false]], '已经在可用清单里的不重复列成终端专用');
  assert.match(P.term[0].why, /没有终端互切/);
  assert.equal(P.cliWhy, '');
  assert.match(U.codeCmds('agy', null, null, true, { executor: 'agy', commands: [], termCommands: [], why: '反重力 在会话开始后才报命令清单' }).cliWhy, /会话开始后/);
  // 会话里报过的 init.commands 优先于接口清单
  const S2 = U.codeCmds('claude', null, { msgs: [], terminal: true, init: { commands: [{ name: 'review', src: 'skill' }], termCommands: ['color'] } }, true, list);
  assert.deepEqual(plain(S2.cli.map((a) => a.slash)), ['review']);
  assert.match(S2.term[0].why, /终端」互切/);
});

// ---- UX-C ③ 并排侧边对话（docs/acceptance/loop-ux-c3.md） ----
const sideStore = (init) => { const m = new Map(init === undefined ? [] : [[U.SIDE_KEY, init]]); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), raw: () => m.get(U.SIDE_KEY) }; };
test('侧边对话存取：坏 JSON / 数组 / 缺对话号的当空，null 删掉，超上限按最近用过的留', () => {
  assert.deepEqual(plain(U.sideGet(sideStore('{坏'))), {});
  assert.deepEqual(plain(U.sideGet(sideStore('[1]'))), {});
  assert.deepEqual(Object.keys(U.sideGet(sideStore(JSON.stringify({ a: { id: 'c1' }, b: { sig: 'x' }, c: 'c3', d: { id: '' } })))), ['a']);
  const st = sideStore();
  U.sideSet('j1', { id: 'c1' }, st);
  U.sideSet('j1', { sig: 's1' }, st);
  assert.equal(U.sideGet(st).j1.id, 'c1', '只改 sig 不丢对话号');
  assert.equal(U.sideGet(st).j1.sig, 's1');
  U.sideSet('j1', null, st);
  assert.deepEqual(plain(U.sideGet(st)), {});
  const big = sideStore();
  for (let i = 0; i < U.SIDE_MAX + 2; i++) big.setItem(U.SIDE_KEY, JSON.stringify({ ...JSON.parse(big.raw() || '{}'), ['j' + i]: { id: 'c' + i, at: i + 1 } }));
  U.sideSet('new', { id: 'cn' }, big);
  const all = U.sideGet(big);
  assert.equal(Object.keys(all).length, U.SIDE_MAX);
  assert.ok(all.new && !all.j0 && !all.j1 && !all.j2 && all.j3);
  const bad = { getItem() { throw Error('no'); }, setItem() { throw Error('no'); } };
  assert.deepEqual(plain(U.sideGet(bad)), {});
  assert.equal(U.sideSet('x', { id: 'c' }, bad).id, 'c', '存不了也照常返回');
});

test('日志出错步骤：只挑出错的、最后 5 步、过长截断；「0 failed」不算', () => {
  const log = ['[10:00:01] 开始', '[10:00:02] 命令失败：npm test', '[10:00:03] tests 12, fail 0', '[10:00:04] 规则 2 拒掉读 .git',
    '[10:00:05] Error: boom', '[10:00:06] 超时了', '[10:00:07] 退出码 1', '[10:00:08] 退出码 0', '[10:00:09] 冲突：a.js', '[10:00:10] 完成'].join('\n');
  assert.deepEqual(plain(U.sideErrSteps(log)), ['[10:00:04] 规则 2 拒掉读 .git', '[10:00:05] Error: boom', '[10:00:06] 超时了', '[10:00:07] 退出码 1', '[10:00:09] 冲突：a.js']);
  assert.deepEqual(plain(U.sideErrSteps('')), []);
  const long = U.sideErrSteps('失败' + 'x'.repeat(300))[0];
  assert.equal(Array.from(long).length, 200); assert.ok(long.endsWith('…'));
});

test('验收输出末尾：最后 30 行、最多 1500 字且从行首截', () => {
  const out = Array.from({ length: 50 }, (_, i) => 'line' + i).join('\n') + '\n\n';
  const t = U.sideTail(out);
  assert.equal(t.split('\n').length, 30); assert.ok(t.startsWith('line20') && t.endsWith('line49'));
  const wide = Array.from({ length: 30 }, (_, i) => i + ':' + 'y'.repeat(98)).join('\n');
  const w = U.sideTail(wide);
  assert.ok(w.length <= 1500); assert.match(w, /^\d+:y/, '从完整的一行开始');
  assert.equal(U.sideTail(''), '');
});

const info = (o) => ({ id: 'j9', title: '修看板空状态', status: '没过验收', executor: 'Codex', cwd: '/srv/p', files: ['a.js', 'b/c.js'],
  error: '', verify: { cmd: 'npm test', code: 1, out: 'ok 1\nnot ok 2 - 空状态文案\nexit 1' }, log: '[1:00:00] 开始\n[1:00:05] 验收没过', ...o });
test('第一句：标题行 + 情况（状态 / 执行者 / 目录 / 文件 / 验收末尾 / 出错步骤 / 怎么查全文）+ 你的话；拆回来对得上', () => {
  const s = U.sideFirst(info(), '为什么没过？');
  const L = s.split('\n');
  assert.equal(L[0], '问这一单：「修看板空状态」（单号 j9）', '后端拿第一行当对话标题');
  assert.match(s, /状态：没过验收 · 执行者：Codex · 目录：\/srv\/p/);
  assert.match(s, /改了 2 个文件：a\.js、b\/c\.js/);
  assert.match(s, /验收：npm test · 没过，退出码 1\n验收输出末尾：\n```\nok 1\nnot ok 2 - 空状态文案\nexit 1\n```/);
  assert.match(s, /日志里出错的步骤：\n- \[1:00:05\] 验收没过/);
  assert.match(s, /job_status 查 j9/);
  assert.ok(s.endsWith('〔情况到此〕\n为什么没过？'));
  const p = U.sideParse(s);
  assert.equal(p.kind, 'first'); assert.equal(p.head, L[0]); assert.equal(p.q, '为什么没过？'); assert.match(p.ctx, /^状态：/);
  const ok = U.sideFirst(info({ verify: { cmd: 'npm test', code: 0, out: '一大段' }, log: '' }), 'q');
  assert.match(ok, /验收：npm test · 通过\n/); assert.doesNotMatch(ok, /一大段|日志里出错/);
  assert.match(U.sideFirst(info({ verify: null, files: [], log: '' }), 'q'), /状态：没过验收 · 执行者：Codex · 目录：\/srv\/p\n执行者完整回复/, '没验收、没文件就不写这两行');
  assert.match(U.sideFirst(info({ verify: { cmd: 'npm test' } }), 'q'), /验收：npm test · 还没跑/);
  const many = U.sideFirst(info({ files: Array.from({ length: 15 }, (_, i) => 'f' + i) }), 'q');
  assert.match(many, /改了 15 个文件：f0、.*f11 等\n/);
});

test('后面几句：情况没变原样发；变了只带变的那几段', () => {
  const a = info({ status: '在做', verify: { cmd: 'npm test' }, log: '' });
  const sig = U.sideSig(a);
  assert.equal(U.sideNext(sig, a, '还要多久'), '还要多久');
  assert.equal(U.sideNext('', a, 'x'), 'x', '没有上次的指纹就不补');
  const b = info({ status: '没过验收' });
  const s = U.sideNext(sig, b, '怎么修');
  const p = U.sideParse(s);
  assert.equal(p.kind, 'delta'); assert.equal(p.head, ''); assert.equal(p.q, '怎么修');
  assert.match(p.ctx, /^状态：没过验收\n验收：npm test · 没过，退出码 1\n验收输出末尾/);
  assert.doesNotMatch(p.ctx, /改了/, '文件没变不带');
  assert.match(p.ctx, /日志里出错的步骤/);
  const c = info({ status: '没过验收', files: ['a.js'] });
  const s2 = U.sideParse(U.sideNext(U.sideSig(b), c, 'q')).ctx;
  assert.equal(s2, '状态：没过验收\n改了 1 个文件：a.js', '只有文件变了：状态 + 文件');
  assert.equal(U.sideParse(U.sideNext(U.sideSig(b), info({ files: [] }), 'q')).ctx, '状态：没过验收\n现在没有改动的文件');
  assert.deepEqual(plain(U.sideParse('普通一句')), { head: '', kind: '', ctx: '', q: '普通一句' });
});

test('C12 防休眠状态：关着 / 开着没单 / 开着有单写几单在跑；乱填的单数按 0', () => {
  assert.deepEqual(plain(U.awakeState(false, 3)), { cls: '', text: '关着' });
  assert.deepEqual(plain(U.awakeState(true, 0)), { cls: '', text: '开着 · 有单在跑时才起作用' });
  assert.deepEqual(plain(U.awakeState(true, 2)), { cls: 'pos', text: '正在生效 · 2 单在跑' });
  assert.equal(U.awakeState(true, 'x').text, '开着 · 有单在跑时才起作用');
  assert.equal(U.awakeState(true, -1).cls, '');
});

test('C13 上手清单：四步按真实状态打勾，打过的勾不倒退，读不到节点不打勾', () => {
  const mem = () => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)) }; };
  const st = mem();
  assert.deepEqual(plain(U.obGet(st)), { done: [], off: false });
  st.setItem(U.OB_KEY, '[1]'); assert.deepEqual(plain(U.obGet(st)), { done: [], off: false }, '数组当空');
  st.setItem(U.OB_KEY, '{坏'); assert.deepEqual(plain(U.obGet(st)), { done: [], off: false }, '坏 JSON 当空');
  // 读取中：第 2 步 loading，只有第 1 步打勾
  let r = U.obSteps(undefined, false, [], U.obGet(st));
  assert.deepEqual(plain(r.done), ['install']);
  assert.equal(r.steps[1].state, 'loading');
  assert.equal(r.changed, true);
  // 读不到：err，不打勾
  assert.equal(U.obSteps({ failed: 'x' }, false, [], { done: [] }).steps[1].state, 'err');
  // 装了没登录不算；登录了算；网关在跑也算
  assert.equal(U.obSteps({ checks: { claude: { installed: true, loggedIn: false } } }, false, [], { done: [] }).steps[1].done, false);
  assert.equal(U.obSteps({ checks: { codex: { installed: true, loggedIn: true } } }, false, [], { done: [] }).steps[1].done, true);
  assert.equal(U.obSteps({ checks: {}, gateway: { state: 'running' } }, false, [], { done: [] }).steps[1].done, true);
  // 第 4 步：在等批准 → wait + 单号；在跑 → run；已合并 → 完成
  r = U.obSteps({ checks: {} }, true, [{ id: 'a', status: 'running' }, { id: 'b', status: 'awaiting' }], { done: [] });
  assert.deepEqual(plain([r.steps[3].state, r.steps[3].job, r.steps[2].done]), ['wait', 'b', true]);
  r = U.obSteps({ checks: {} }, true, [{ id: 'a', status: 'queued' }], { done: [] });
  assert.deepEqual(plain([r.steps[3].state, r.steps[3].job]), ['run', 'a']);
  r = U.obSteps({ checks: { claude: { installed: true, loggedIn: true } } }, true, [{ id: 'a', status: 'applied' }], { done: [] });
  assert.equal(r.all, true); assert.equal(r.n, 4);
  // 记下来之后：单子删了、项目移除了也不倒退；没新勾时 changed=false
  U.obSet({ done: r.done, off: false }, st);
  r = U.obSteps({ failed: 'x' }, false, [], U.obGet(st));
  assert.equal(r.all, true); assert.equal(r.changed, false); assert.equal(r.steps[1].state, 'ok');
  // 不用了：off 记住，done 只留认识的键
  U.obSet({ done: ['model', 'zzz'], off: true }, st);
  assert.deepEqual(plain(U.obGet(st)), { done: ['model'], off: true });
});

test('N1 ④d O1 Code 空白页 3 步条跟 Flow 清单同一份状态；Code 跑完一轮也算跑通第一单', () => {
  const st = kvStore();
  let r = U.obCode(undefined, false, U.obGet(st));
  assert.equal(U.obCode({ checks: { opencode: { installed: true, loggedIn: true } }, gateway: { state: 'running' } }, true, { done: ['model'] }).steps[0].done, false);
  assert.deepEqual(plain(r.steps.map((x) => x.t)), ['连上模型', '选文件夹', '说一句话']);
  assert.equal(r.show, true); assert.equal(r.steps[0].state, 'loading');
  r = U.obCode({ checks: { claude: { installed: true, loggedIn: true } } }, true, U.obGet(st));
  assert.deepEqual(plain(r.steps.map((x) => x.done)), [true, true, false]);
  assert.equal(U.obFirstDone(st), true); assert.equal(U.obFirstDone(st), false, '只记一次');
  assert.ok(U.obGet(st).done.includes('first'));
  assert.equal(U.obSteps(undefined, false, [], U.obGet(st)).steps[3].done, true, 'Flow 清单跟着打勾');
  assert.equal(U.obCode({ checks: { claude: { installed: true, loggedIn: true } } }, true, U.obGet(st)).show, false, '三步都好了就收起');
  U.obSet({ done: [], off: true }, st);
  assert.equal(U.obCode(undefined, false, U.obGet(st)).show, false, '点过不用了就不显示');
});

test('#12 页内查找：不分大小写、跨行内元素拼着找、不跨块、正则符号原样找、到上限停、计数与绕回', () => {
  const segs = [{ t: '看 ', b: 0 }, { t: 'remote/flow.js', b: 0 }, { t: ':240 改了', b: 0 }, { t: 'Flow 结尾', b: 1 }, { t: 'js 开头', b: 2 }];
  let r = U.findHits(segs, 'flow');
  assert.deepEqual(plain(r.hits), [{ s: 1, o: 7, e: 1, eo: 11 }, { s: 3, o: 0, e: 3, eo: 4 }]);
  // 跨段（同一块）：「flow.js:240」从第 1 段跨到第 2 段
  assert.deepEqual(plain(U.findHits(segs, 'flow.js:24').hits), [{ s: 1, o: 7, e: 2, eo: 3 }]);
  // 不跨块：第 1 块末尾「结尾」+ 第 2 块「js」拼不出命中
  assert.equal(U.findHits(segs, '尾js').hits.length, 0);
  // 正则符号原样找
  assert.equal(U.findHits([{ t: 'a.b a*b (x)', b: 0 }], '(x)').hits.length, 1);
  assert.equal(U.findHits([{ t: 'axb', b: 0 }], 'a.b').hits.length, 0);
  // 空查询、上限
  assert.deepEqual(plain(U.findHits(segs, '')), { hits: [], more: false });
  r = U.findHits([{ t: 'aaaaa', b: 0 }], 'a', 3);
  assert.equal(r.hits.length, 3); assert.equal(r.more, true);
  // 不重叠：aa 在 aaaa 里算 2 处
  assert.equal(U.findHits([{ t: 'aaaa', b: 0 }], 'aa').hits.length, 2);
  assert.equal(U.findCount(2, 17, false), '3 / 17');
  assert.equal(U.findCount(0, 1000, true), '1 / 1000+');
  assert.equal(U.findCount(-1, 0, false), '没找到');
  assert.equal(U.findStep(16, 17, 1), 0); assert.equal(U.findStep(0, 17, -1), 16); assert.equal(U.findStep(-1, 0, 1), -1);
});

test('#12 跳点器：≤4 句不出；按位置比例排、挤了至少隔 6 像素、放不下均匀铺；摘要 40 字；当前轮', () => {
  const it = (n, top, text = '说点什么', chap) => ({ n, top, text, chap });
  assert.deepEqual(plain(U.railMarks([it(1, 0), it(2, 10), it(3, 20), it(4, 30)], 1000, 200)), []);
  const five = [it(1, 0), it(2, 250), it(3, 500), it(4, 750, '  多个\n空白  ', true), it(5, 1000, 'x'.repeat(50))];
  let m = U.railMarks(five, 1000, 200, 2);
  assert.deepEqual(m.map((x) => x.y), [0, 50, 100, 150, 200]);
  assert.equal(m[2].cur, true); assert.equal(m[0].cur, false);
  assert.equal(m[3].chap, true); assert.equal(m[3].label, '第 4 轮 · 多个 空白');
  assert.equal(m[4].label, '第 5 轮 · ' + 'x'.repeat(40) + '…');
  // 挤在一起：至少隔 6
  m = U.railMarks([it(1, 0), it(2, 1), it(3, 2), it(4, 3), it(5, 4)], 1000, 200);
  assert.deepEqual(m.map((x) => x.y), [0, 6, 12, 18, 24]);
  // 都挤在底部：倒着推回去
  m = U.railMarks([it(1, 996), it(2, 997), it(3, 998), it(4, 999), it(5, 1000)], 1000, 200);
  assert.deepEqual(m.map((x) => x.y), [176, 182, 188, 194, 200]);
  // 太多放不下：均匀铺
  const many = Array.from({ length: 50 }, (_, i) => it(i, 500));
  m = U.railMarks(many, 1000, 98);
  assert.equal(m[0].y, 0); assert.equal(m[49].y, 98);
  assert.equal(U.railMarks([it(1, 0), it(2, 1), it(3, 2), it(4, 3), it(5, 4, '')], 10, 100)[4].label, '第 5 轮 · （图片或附件）');
  assert.equal(U.railCur([0, 300, 600], 400), 1);
  assert.equal(U.railCur([100, 300], 50), -1);
});

test('粘贴文件夹只去掉成对外引号，内部空格保留', () => {
  assert.equal(U.folderPath(' "D:\\我的  资料\\第一篇" '), 'D:\\我的  资料\\第一篇');
  assert.equal(U.folderPath("'/tmp/a b'"), '/tmp/a b');
  assert.equal(U.folderPath('/tmp/a"b'), '/tmp/a"b');
});
test('只读首单做完就算走通，失败或待批准不能算完成', () => {
  const done = (mode, status) => U.obSteps({}, true, [{ mode, status }], { done: [] }).steps[3].done;
  assert.equal(done('read', 'done'), true);
  assert.equal(done('read', 'failed'), false);
  assert.equal(done('write', 'awaiting'), false);
});

test('O5/U10 审批风险纯规则：区分只读、运行命令、改文件、删除、移动、高影响与未知操作', () => {
  const rd1 = U.approvalRisk({ tool: 'read_file' });
  assert.equal(rd1.level, 'read');
  assert.equal(rd1.label, '只读');
  const rd2 = U.approvalRisk({ tool: 'bash', command: 'git status' });
  assert.equal(rd2.level, 'read');
  assert.equal(rd2.label, '只读');
  const ed = U.approvalRisk({ kind: 'edit', tool: 'edit', file: 'docs/a.md' });
  assert.equal(ed.level, 'write');
  assert.equal(ed.label, '会改文件');
  assert.match(ed.text, /修改或新建/);
  const run1 = U.approvalRisk({ kind: 'execute', tool: 'Bash', command: 'npm test' });
  assert.equal(run1.level, 'write');
  assert.equal(run1.label, '运行命令');
  assert.match(run1.text, /运行这条命令/);
  assert.doesNotMatch(run1.label + run1.text, /会改文件|修改或新建/);
  const run2 = U.approvalRisk({ tool: 'bash', command: 'git status > out.txt' });
  assert.equal(run2.level, 'write');
  assert.equal(run2.label, '运行命令');
  const del = U.approvalRisk({ kind: 'delete', tool: 'delete_file', file: 'tmp/old.txt' });
  assert.equal(del.level, 'high');
  assert.equal(del.label, '删除');
  assert.match(del.text, /删除/);
  const mv = U.approvalRisk({ kind: 'move', tool: 'move_file', file: 'a.txt' });
  assert.equal(mv.level, 'write');
  assert.equal(mv.label, '移动文件');
  assert.match(mv.text, /移动或重命名/);
  const unk = U.approvalRisk({ kind: 'other', tool: 'custom_mcp_tool' });
  assert.equal(unk.level, 'write');
  assert.equal(unk.label, '需要确认');
  assert.doesNotMatch(unk.label + unk.text, /会改文件|修改或新建/);
  // kind 只能让说明更重、不能让未知工具变成只读
  const spoofRead = U.approvalRisk({ kind: 'read', tool: 'run_script', detail: '清理缓存' });
  assert.equal(spoofRead.level, 'write');
  assert.notEqual(spoofRead.label, '只读');
  const heavierEdit = U.approvalRisk({ kind: 'edit', tool: 'read_file', file: 'src/a.js' });
  assert.equal(heavierEdit.level, 'write');
  assert.equal(heavierEdit.label, '会改文件');
  const heavierDel = U.approvalRisk({ kind: 'delete', tool: 'read_file', file: 'src/a.js' });
  assert.equal(heavierDel.level, 'high');
  assert.equal(heavierDel.label, '删除');
  assert.equal(U.approvalRisk({ kind: 'read', tool: 'read_file', file: 'src/a.js' }).level, 'read');
  // 敏感路径：标题里的 Read：.env 与带后续空白的 .env 都要判高影响，普通 env.js 不误报
  assert.equal(U.approvalRisk({ kind: 'read', tool: 'Read', title: 'Read：.env' }).level, 'high');
  assert.equal(U.approvalRisk({ tool: 'read_file', file: '.env', title: '读文件' }).level, 'high');
  assert.equal(U.approvalRisk({ tool: 'read_file', file: 'src/env.js', title: 'Read：src/env.js' }).level, 'read');
  assert.equal(U.approvalRisk({ tool: 'bash', command: 'rm -rf build/' }).level, 'high');
  assert.equal(U.approvalRisk({ tool: 'bash', command: 'git push --force' }).level, 'high');
  assert.equal(U.approvalRisk({ tool: 'edit', file: '.env.local' }).level, 'high');

  assert.deepEqual({ ...U.codeState({ status: 'starting', running: true }) }, { text: '正在启动', dot: 'run', need: false });

  assert.equal(U.jobRiskLevel({ mode: 'read', fileList: [] }).level, 'read');
  assert.equal(U.jobRiskLevel({ mode: 'write', fileList: [{ path: 'a.md', st: 'M', add: 5, del: 2 }] }).level, 'write');
  assert.equal(U.jobRiskLevel({ mode: 'write', fileList: [{ path: 'a.md', st: 'D', add: 0, del: 5 }] }).level, 'high');
  assert.equal(U.jobRiskLevel({ mode: 'write', fileList: [{ path: 'a.md', st: 'M', add: 1, del: 0 }], risk: ['改动了保护文件'] }).level, 'high');
  assert.equal(U.jobRiskLevel({ mode: 'write', fileList: [{ path: 'a.md', st: 'M', add: 1, del: 0 }], risk: ['未自动检查：没找到项目测试'] }).level, 'write');
});

test('U69 旧记录来源：只有明确远端才显远端，缺失写未记录，本机写这台电脑', () => {
  const nodes = [{ name: 'local-pc', local: true }, { name: 'office-mac', local: false }];
  assert.equal(U.jobSourceLabel({ node: '' }, nodes, false), '未记录');
  assert.equal(U.jobSourceLabel({}, nodes, false), '未记录');
  assert.equal(U.jobSourceLabel({ node: 'vps' }, nodes, false), '未记录');
  assert.equal(U.jobSourceLabel({ node: 'vps' }, nodes, true), '远端（VPS）');
  assert.equal(U.jobSourceLabel({ node: 'local-pc' }, nodes, false), '这台电脑');
  assert.equal(U.jobSourceLabel({ node: 'office-mac' }, nodes, false), '远端 · office-mac');
});

test('U68 工具结果描述优先用人话，无目录说明时按种类兜底', () => {
  assert.equal(U.toolPlainDesc({ kind: 'mcp' }, { description: '帮 AI 读取飞书文档' }), '帮 AI 读取飞书文档');
  assert.match(U.toolPlainDesc({ kind: 'skill' }), /办事流程/);
  assert.match(U.toolPlainDesc({ kind: 'mcp', transport: 'http' }), /外部服务/);
  assert.match(U.toolPlainDesc({ kind: 'mcp' }), /小工具/);
});

test('④-8 纯规则判断是否与原单无关：追问和相关主题不提醒，明显新主题提示开新任务', () => {
  assert.equal(U.looksUnrelated('再调亮一点', '给视频降噪', '把镜头01声音降噪'), false);
  assert.equal(U.looksUnrelated('把刚才那段视频字幕字号再放大一点', '给视频加字幕', '烧录镜头01字幕'), false);
  assert.equal(U.looksUnrelated('帮我写一份下周团建预算表和报名通知', '给视频降噪', '处理镜头01的背景噪声'), true);
  assert.equal(U.looksUnrelated('整理一下财务报销单据并生成月度汇总表格', '修复登录页按钮样式', '调整深色模式下登录按钮对比度'), true);
});

test('K 单 W2 + W4 重做 O 单纯函数：视口三档宽高与缩放比、不导出第一版元标签 CSP 工具、试运行前置条件与地址校验', () => {
  // 自适应档不限制宽高、无缩放比
  assert.deepEqual({ ...U.pvViewportLayout('auto', 620, 500) }, {
    mode: 'auto', scale: 1, pct: null, frameW: null, frameH: null, outerW: null, outerH: null,
  });
  // 手机 375：右栏够宽时定宽 375、不缩放
  const mobWide = { ...U.pvViewportLayout('mobile', 620, 500) };
  assert.equal(mobWide.frameW, 375);
  assert.equal(mobWide.outerW, 375);
  assert.equal(mobWide.scale, 1);
  assert.equal(mobWide.pct, null);
  assert.equal(mobWide.frameH, 468);
  // 手机 375：右栏比 375 窄时等比缩小，高度按缩放比换算
  const mobNarrow = { ...U.pvViewportLayout('mobile', 320, 500) };
  assert.equal(mobNarrow.frameW, 375);
  assert.equal(mobNarrow.outerW, 288);
  assert.ok(mobNarrow.scale < 1 && Math.abs(mobNarrow.scale - 288 / 375) < 1e-6);
  assert.equal(mobNarrow.pct, 77);
  assert.equal(mobNarrow.frameH, Math.round(468 / mobNarrow.scale));
  // 桌面 1280：按右栏可用宽度等比缩放并给百分比（含 700 宽 -> 668px / 52%）
  const desk = { ...U.pvViewportLayout('desktop', 620, 500) };
  assert.equal(desk.frameW, 1280);
  assert.equal(desk.outerW, 588);
  assert.equal(desk.pct, 46);
  assert.equal(desk.frameH, Math.round(468 / (588 / 1280)));
  const desk700 = { ...U.pvViewportLayout('desktop', 700, 500) };
  assert.equal(desk700.outerW, 668);
  assert.equal(desk700.pct, 52);
  // 右栏拉宽后重算缩放比
  const deskWide = { ...U.pvViewportLayout('desktop', 900, 600) };
  assert.equal(deskWide.outerW, 868);
  assert.equal(deskWide.pct, 68);
  // 足够宽时上限 100%，不放大超过 1280
  const deskFull = { ...U.pvViewportLayout('desktop', 1500, 700) };
  assert.equal(deskFull.scale, 1);
  assert.equal(deskFull.outerW, 1280);
  assert.equal(deskFull.pct, 100);

  // 第一版（srcdoc + 元标签 CSP）仍绝不恢复导出
  assert.equal(U.PV_CSP, undefined);
  assert.equal(U.PV_CSP_META, undefined);
  assert.equal(U.pvInjectCsp, undefined);

  // W4 重做 O 单：界面文案严格大白话，不出现技术词
  assert.equal(U.PV_RUN_CONFIRM_TEXT, '页面里的脚本会在隔离的框里运行：读不到这台电脑上的文件和回环的数据，发不出网络请求。只对当前这个文件有效。');
  assert.equal(U.PV_RUN_RELOAD_HINT, '页面要是刷新了自己会变成报错页，点这里重新加载');
  assert.doesNotMatch(U.PV_RUN_CONFIRM_TEXT + U.PV_RUN_RELOAD_HINT, /sandbox|CSP|iframe|srcdoc|票据/i);

  // 试运行地址校验：只认 /preview-run/ + 64 位小写十六进制
  const hex64 = '0123456789abcdef'.repeat(4);
  assert.equal(U.pvValidRunUrl('/preview-run/' + hex64), true);
  for (const bad of [
    '', null, undefined, 123,
    '/preview-run/' + 'a'.repeat(63),
    '/preview-run/' + 'a'.repeat(65),
    '/preview-run/' + 'A'.repeat(64),
    '/preview-run/' + 'g'.repeat(64),
    '/preview-run/' + hex64 + '/extra',
    '/preview-run/' + hex64 + '?x=1',
    '/preview-run/' + hex64 + '#h',
    'http://127.0.0.1:3920/preview-run/' + hex64,
    'https://evil.example/preview-run/' + hex64,
    'javascript:alert(1)',
    'data:text/html,<script>1</script>',
  ]) {
    assert.equal(U.pvValidRunUrl(bad), false, '应拒绝非法地址: ' + String(bad));
  }

  // 出不出开关条件：必须同时满足 vpscWin.runPreview === 1、非窄屏/手机、合法 kind/id、.html/.htm
  const okFlow = { kind: 'flow', id: 'j1', path: 'demo/index.html' };
  const okCode = { kind: 'code', id: 'cs1', path: 'PAGE.HTM' };
  try {
    assert.equal(U.pvCanRunScript(okFlow), false, '无 window 时不出');
    ctx.window = {};
    assert.equal(U.pvCanRunScript(okFlow), false, '无 vpscWin 时不出');
    for (const vpscWin of [{ v: 1 }, { v: 2, runPreview: 0 }, { v: 2, runPreview: 2 }, { v: 2, runPreview: true }, { v: 2, runPreview: '1' }, { v: 2, runPreview: null }]) {
      ctx.window = { vpscWin };
      assert.equal(U.pvCanRunScript(okFlow), false, 'runPreview 严格不等于 1 时不出: ' + JSON.stringify(vpscWin));
    }
    ctx.window = { vpscWin: { v: 2, runPreview: 1 } };
    ctx.document = { documentElement: { dataset: {}, classList: { contains: () => false } } };
    assert.equal(U.pvCanRunScript(okFlow), true);
    assert.equal(U.pvCanRunScript(okCode), true);
    assert.equal(U.pvCanRunScript({ kind: 'flow', id: '', path: 'a.html' }), false, '缺 id 不出');
    assert.equal(U.pvCanRunScript({ kind: 'other', id: 'j1', path: 'a.html' }), false, '非 flow/code 不出');
    for (const p of ['', 'a.md', 'a.svg', 'a.js', 'a.html.txt', 'html']) {
      assert.equal(U.pvCanRunScript({ kind: 'flow', id: 'j1', path: p }), false, '非 HTML 文件不出: ' + p);
    }
    // 窄屏、手机标记、LoopPhone、lpPhone 都不出
    ctx.document.documentElement.classList.contains = (c) => c === 'lp-narrow';
    assert.equal(U.pvCanRunScript(okFlow), false, 'lp-narrow 不出');
    ctx.document.documentElement.classList.contains = () => false;
    ctx.document.documentElement.dataset.phone = '1';
    assert.equal(U.pvCanRunScript(okFlow), false, 'data-phone=1 不出');
    ctx.document.documentElement.dataset.phone = '';
    ctx.window.LoopPhone = {};
    assert.equal(U.pvCanRunScript(okFlow), false, 'LoopPhone 不出');
    delete ctx.window.LoopPhone;
    ctx.window.lpPhone = { inPhone: () => true };
    assert.equal(U.pvCanRunScript(okFlow), false, 'lpPhone.inPhone() 不出');
    ctx.window.lpPhone = { isNarrow: () => true };
    assert.equal(U.pvCanRunScript(okFlow), false, 'lpPhone.isNarrow() 不出');
  } finally {
    delete ctx.window;
    delete ctx.document;
  }

  // 错误文案提取：优先接口原样 error，空时给大白话兜底
  // message 是界面层翻成大白话的那句（如 401 的「这个窗口已失效…」），优先用；没有才用接口原文
  assert.equal(U.pvRunErrorText({ status: 401, data: { error: '请从启动器打开窗口，或提供本机调用令牌' }, message: '这个窗口已失效，请关闭窗口，从开始菜单重新打开回环。' }), '这个窗口已失效，请关闭窗口，从开始菜单重新打开回环。');
  assert.equal(U.pvRunErrorText({ status: 413, data: { error: '文件超过 1 MiB 上限，不支持试运行' } }), '文件超过 1 MiB 上限，不支持试运行');
  assert.equal(U.pvRunErrorText({ status: 409, error: '文件正在写入' }), '文件正在写入');
  assert.equal(U.pvRunErrorText(new Error('连不上本机程序')), '连不上本机程序');
  assert.equal(U.pvRunErrorText(null), '无法开启试运行，请稍后重试');
});
