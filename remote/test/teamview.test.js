'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const tv = require('../../local/public/teamview.js');

const item = (id, tl, over = {}) => ({ id, kind: id.startsWith('BD-') ? 'ticket' : 'job', title: '单 ' + id, createdAt: tl[0].t, timeline: tl, cost: null, ...over });
const data = (items, edges = [], events = []) => ({ since: 0, now: 1000, crew: [{ key: 'codex', model: 'm1' }, { key: 'opencode', model: '' }, { key: 'agy', model: '' }], nodes: [], items, edges, events });

test('某一时刻的状态：还没建的是 null，之后取最后一个不晚于它的点', () => {
  const it = item('a', [{ t: 10, s: 'todo' }, { t: 20, s: 'run', who: 'codex' }, { t: 30, s: 'done' }]);
  assert.equal(tv.tvStateAt(it, 5), null);
  assert.equal(tv.tvStateAt(it, 25).s, 'run');
  assert.equal(tv.tvStateAt(it, 99).s, 'done');
});

test('布局：按上下游分层左 → 右；没有上下游时一层占满三列；编队四个位置和设计稿一致', () => {
  const flat = tv.tvLayout(data([1, 2, 3, 4].map((n) => item('j' + n, [{ t: n, s: 'todo' }]))));
  assert.equal(flat.lanes.length, 1);
  assert.equal(flat.lanes[0].cols, 3);
  assert.deepEqual(['codex', 'opencode', 'agy', 'worker'].map((k) => flat.crewX[k]), [120, 360, 600, 840]);
  const deep = tv.tvLayout(data([item('a', [{ t: 1, s: 'todo' }]), item('b', [{ t: 2, s: 'todo' }]), item('c', [{ t: 3, s: 'todo' }])],
    [{ from: 'a', to: 'b' }, { from: 'b', to: 'c' }]));
  assert.ok(deep.pos.a.x < deep.pos.b.x && deep.pos.b.x < deep.pos.c.x);
  const loop = tv.tvLayout(data([item('a', [{ t: 1, s: 'todo' }]), item('b', [{ t: 2, s: 'todo' }])], [{ from: 'a', to: 'b' }, { from: 'b', to: 'a' }]));
  assert.ok(loop.lanes.length <= 2, '有环不死循环');
});

test('布局：有上下游的单单独一块分层，其余放下面铺满宽度；窄了列数跟着少', () => {
  const items = ['a', 'b', 'c', 'd', 'e', 'f'].map((id, n) => item(id, [{ t: n, s: 'todo' }]));
  const lay = tv.tvLayout(data(items, [{ from: 'a', to: 'b' }]));
  const chain = lay.lanes.filter((l) => !l.loose), loose = lay.lanes.find((l) => l.loose);
  assert.equal(chain.length, 2);
  assert.ok(lay.pos.a.x < lay.pos.b.x && lay.pos.a.y === lay.pos.b.y);
  assert.deepEqual(loose.ids, ['f', 'e', 'd', 'c'], '最新建的排最上面');
  assert.equal(loose.cols, 3);
  assert.ok(loose.y >= chain[0].y + chain[0].h && lay.pos.c.y > lay.pos.a.y);
  assert.equal(tv.tvLayout(data(items, [{ from: 'a', to: 'b' }]), 560).lanes.find((l) => l.loose).cols, 2);
  const narrow = tv.tvLayout(data(items, [{ from: 'a', to: 'b' }]), 480);
  assert.equal(narrow.lanes.find((l) => l.loose).cols, 1);
  assert.ok(narrow.crewW <= 480 / 4, '编队牌子不互相压');
});

test('布局：超过 18 张换紧凑卡片 4 列，卡片不重叠', () => {
  const lay = tv.tvLayout(data(Array.from({ length: 30 }, (_, n) => item('j' + n, [{ t: n, s: 'todo' }]))));
  assert.ok(lay.compact);
  assert.equal(lay.lanes[0].cols, 4);
  const boxes = Object.values(lay.pos);
  for (let i = 0; i < boxes.length; i++) for (let k = i + 1; k < boxes.length; k++) {
    const a = boxes[i], b = boxes[k];
    assert.ok(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y, '第 ' + i + ' 和 ' + k + ' 张重叠');
  }
  assert.ok(boxes.every((p) => p.x + p.w <= lay.W));
});

test('画面：上游没完成是「等依赖」灰线，完成后下游「待派」绿线流动；执行中有队员连线；当前一步的消息沿编队飞', () => {
  const items = [item('BD-1', [{ t: 1, s: 'todo' }, { t: 5, s: 'run', who: 'codex' }, { t: 9, s: 'done', who: 'codex' }]),
    item('BD-2', [{ t: 2, s: 'todo' }])];
  const events = [{ t: 5, kind: 'assign', from: 'lead', to: 'codex', item: 'BD-1', text: '去做' }, { t: 9, kind: 'report', from: 'codex', to: 'lead', item: 'BD-1', text: '做完了' }];
  const d = data(items, [{ from: 'BD-1', to: 'BD-2' }], events), lay = tv.tvLayout(d);
  const f0 = tv.tvFrame(d, lay, 0);
  assert.equal(f0.cards.find((c) => c.id === 'BD-2').label, '等依赖');
  assert.ok(f0.links.some((l) => l.kind === 'dep-wait'));
  assert.ok(f0.links.some((l) => l.kind === 'run'));
  assert.equal(f0.crew.find((m) => m.key === 'codex').tone, 'run');
  assert.equal(f0.fly.kind, 'assign');
  const f1 = tv.tvFrame(d, lay, 1);
  assert.equal(f1.cards.find((c) => c.id === 'BD-2').label, '待派');
  assert.ok(f1.links.some((l) => l.kind === 'dep-flow'));
  assert.equal(f1.crew.find((m) => m.key === 'codex').state, '刚交单');
  assert.deepEqual([f1.stats.done, f1.stats.open, f1.stats.total], [1, 1, 2]);
});

test('画面：开始前（-1 步）还没建的单藏起来；执行者是「你」时不画飞行消息', () => {
  const items = [item('a', [{ t: 0, s: 'todo' }]), item('b', [{ t: 50, s: 'todo' }])];
  const d = data(items, [], [{ t: 50, kind: 'dm', from: 'me', to: 'codex', item: 'b', text: '问一句' }]), lay = tv.tvLayout(d);
  const f = tv.tvFrame(d, lay, -1);
  assert.equal(f.cards.find((c) => c.id === 'b').hidden, true);
  assert.equal(tv.tvFrame(d, lay, 0).fly, null);
});

test('通讯：只到当前这一步，最新在上，按分类过滤，标出「刚刚」', () => {
  const ev = [{ t: 1, kind: 'assign', from: 'lead', to: 'codex', text: 'a' }, { t: 2, kind: 'report', from: 'codex', to: 'lead', text: 'b' }, { t: 3, kind: 'sys', text: 'c' }];
  const d = data([], [], ev);
  assert.deepEqual(tv.tvFeed(d, 1).map((e) => e.text), ['b', 'a']);
  assert.ok(tv.tvFeed(d, 1)[0].isNew);
  assert.deepEqual(tv.tvFeed(d, 2, 'assign').map((e) => e.text), ['a']);
  assert.equal(tv.tvFeed(d, 2)[0].hasPeople, false);
  assert.equal(tv.tvFeed(d, 0)[0].fromName, 'Claude 主控');
});

test('复查意见：最后一步按「现在」算；总数不算取消；不认识的消息类型归系统', () => {
  const items = [item('a', [{ t: 1, s: 'todo' }]), item('b', [{ t: 2, s: 'todo' }, { t: 500, s: 'run', who: 'codex' }]), item('c', [{ t: 3, s: 'todo' }, { t: 4, s: 'cancel' }])];
  const d = data(items, [], [{ t: 3, kind: 'x<y', from: 'lead', to: 'codex', item: 'a', text: '派' }]), lay = tv.tvLayout(d);
  const f = tv.tvFrame(d, lay, 0);
  assert.equal(f.cards.find((c) => c.id === 'b').label, '执行中');
  assert.equal(f.stats.total, 2);
  assert.equal(f.fly.kind, 'sys');
  assert.equal(tv.tvFeed(d, 0)[0].kind, 'sys');
  assert.equal(tv.tvFrame(data(items), lay, -1).cards.find((c) => c.id === 'b').label, '执行中', '没有消息时开始前也是现在');
  assert.equal(tv.tvName('constructor'), 'constructor');
});

test('范围：今天 / 本月按北京时间的日历算，近 7 天往回 7×24 小时', () => {
  const now = Date.UTC(2026, 11, 2, 17, 30); // 北京时间 12-03 01:30
  assert.equal(tv.tvSince('today', now), Date.UTC(2026, 11, 2, 16)); // 北京 12-03 零点
  assert.equal(tv.tvSince('month', now), Date.UTC(2026, 10, 30, 16)); // 北京 12-01 零点
  assert.equal(tv.tvSince('week', now), now - 7 * 86400e3);
});

test('头像与角色：新执行者共用通用机器人按名字换色；审查单写「审查」；牌子上的模型取正在跑的那张', () => {
  assert.deepEqual(tv.tvAvatar('codex'), { src: 'img/team/codex.jpg', hue: 0 });
  const a = tv.tvAvatar('doubao'), b = tv.tvAvatar('qwen-tts');
  assert.equal(a.src, 'img/team/generic.jpg');
  assert.ok(a.hue >= 30 && a.hue < 330 && a.hue !== b.hue);
  assert.deepEqual(tv.tvAvatar('doubao'), a, '同名同色');
  assert.equal(tv.tvAvatar('me'), null);
  const items = [item('r1', [{ t: 1, s: 'todo' }, { t: 2, s: 'run', who: 'doubao' }], { role: 'review', model: 'doubao-seed-2' })];
  const d = { ...data(items), crew: [{ key: 'doubao', model: '旧模型' }] }, f = tv.tvFrame(d, tv.tvLayout(d), -1);
  const m = f.crew.find((c) => c.key === 'doubao');
  assert.match(m.state, /^审查 /);
  assert.equal(m.model, 'doubao-seed-2');
});

test('两块谁在上 + 块内顺序：开着的在上；都开着分层在上；都不动看最近动静；同一条链挨在一起', () => {
  const mk = (id, s, t) => item(id, [{ t: 1, s: 'todo' }, { t, s }]);
  const edges = [{ from: 'a', to: 'b' }];
  const top = (lay) => (lay.lanes.reduce((m, l) => (l.y < m.y ? l : m)).loose ? 'loose' : 'chain');
  const run = tv.tvLayout(data([mk('a', 'fail', 5), mk('b', 'cancel', 6), mk('c', 'run', 7)], edges));
  assert.equal(top(run), 'loose'); assert.ok(run.looseFirst && run.pos.c.y < run.pos.a.y);
  assert.equal(top(tv.tvLayout(data([mk('a', 'run', 5), mk('b', 'todo', 6), mk('c', 'run', 7)], edges))), 'chain');
  assert.equal(top(tv.tvLayout(data([mk('a', 'done', 5), mk('b', 'done', 6), mk('c', 'done', 9)], edges))), 'loose');
  assert.equal(top(tv.tvLayout(data([mk('a', 'done', 9), mk('b', 'done', 10), mk('c', 'done', 3)], edges))), 'chain');
  // 块内：没上下游的开着的在上；链按「有开着的链 → 最近动静」整条排，上下游同一行
  const lay = tv.tvLayout(data([mk('x', 'done', 50), mk('y', 'run', 2), mk('p1', 'done', 40), mk('p2', 'done', 41), mk('q1', 'done', 3), mk('q2', 'run', 4)],
    [{ from: 'p1', to: 'p2' }, { from: 'q1', to: 'q2' }]));
  assert.deepEqual(lay.lanes.find((l) => l.loose).ids, ['y', 'x']);
  assert.deepEqual(lay.lanes.filter((l) => !l.loose).map((l) => l.ids), [['q1', 'p1'], ['q2', 'p2']], '有开着的链（q）排在前面');
});

test('反重力点子：两头不全的边不进分层；执行中比排队要紧；下游按上游行对齐', () => {
  const mk = (id, s, t) => item(id, [{ t: 1, s: 'todo' }, { t, s }]);
  const one = tv.tvLayout(data([mk('a', 'done', 5), mk('b', 'done', 6)], [{ from: 'a', to: 'gone' }]));
  assert.ok(one.lanes.every((l) => l.loose), '只剩一头的边不算上下游');
  // 分层里只有排队的、散单里有在跑的 → 散单在上
  const q = tv.tvLayout(data([mk('a', 'done', 5), mk('b', 'todo', 6), mk('c', 'run', 7)], [{ from: 'a', to: 'b' }]));
  assert.ok(q.looseFirst);
  // 第 2 层按上游所在行排：上游 a2 在 a1 后面，那 b2 也排在 b1 后面（不看建单时间）
  const L = tv.tvLayout(data([mk('a1', 'run', 9), mk('a2', 'done', 5), mk('b2', 'done', 8), mk('b1', 'done', 3)],
    [{ from: 'a1', to: 'b1' }, { from: 'a2', to: 'b2' }]), 520);
  const lanes = L.lanes.filter((l) => !l.loose);
  assert.deepEqual(lanes.map((l) => l.ids), [['a1', 'a2'], ['b1', 'b2']]);
  assert.equal(L.pos.a1.y, L.pos.b1.y);
});

test('用户截图：分层每层只占一列（线不穿过旁边的卡）；看板单在执行状态里写全单号', () => {
  const mk = (id, s, t) => item(id, [{ t: 1, s: 'todo' }, { t, s, who: 'opencode' }]);
  const its = [mk('BD-25', 'run', 9), mk('BD-26', 'todo', 8), mk('x1', 'fail', 3), mk('x2', 'fail', 4), mk('y1', 'fail', 3), mk('y2', 'fail', 4)];
  const d = data(its, [{ from: 'BD-25', to: 'BD-26' }, { from: 'x1', to: 'x2' }, { from: 'y1', to: 'y2' }]);
  const L = tv.tvLayout(d);
  const lanes = L.lanes.filter((l) => !l.loose);
  assert.ok(lanes.every((l) => l.cols === 1));
  assert.equal(new Set(lanes[0].ids.map((id) => L.pos[id].x)).size, 1);
  assert.equal(L.pos['BD-25'].y, L.pos['BD-26'].y);
  assert.match(tv.tvFrame(d, L, -1).crew.find((c) => c.key === 'opencode').state, /执行 BD-25/);
});

test('定案 12（F23）：回放中离开队伍页先停，回来从停下的那一步接着放；自己点过暂停的不自己动', () => {
  const vm = require('node:vm'), fs = require('node:fs'), path = require('node:path');
  const on = new Set(['tm-page', 'page-flow']), timers = [];
  const el = (id) => ({ classList: { contains: (c) => c === 'on' && on.has(id), toggle() {}, add() {}, remove() {} }, dataset: {}, style: {}, setAttribute() {} });
  const ctx = vm.createContext({
    S: { page: 'flow' }, ACTS: {}, localStorage: { getItem: () => null, setItem() {} },
    window: { addEventListener() {} }, document: { addEventListener() {}, querySelector: () => null, querySelectorAll: () => [] },
    $: (sel) => el(sel.slice(1)), $$: () => [], setInterval: (fn) => { timers.push(fn); return timers.length; }, clearInterval() {}, setTimeout() {}, clearTimeout() {},
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../../local/public/team.js'), 'utf8'), ctx);
  vm.runInContext('tmRender = tmShell = tmPoll = tmAvail = () => {}; tmLoad = async () => {}; tvLayout = () => ({}); TM.data = { events: [1, 2, 3, 4, 5, 6] };', ctx);
  const TM = vm.runInContext('TM', ctx), tick = () => timers.at(-1)();
  ctx.ACTS['tm-play']();
  tick(); tick();
  assert.equal(TM.step, 1);
  on.delete('tm-page'); tick(); // 切到别的视图
  assert.equal(TM.playing, false); assert.equal(TM.step, 1); assert.equal(TM.resume, true);
  on.add('tm-page'); ctx.teamPage();
  assert.equal(TM.playing, true, '回来接着放'); assert.equal(TM.step, 1, '不从头放');
  tick(); assert.equal(TM.step, 2);
  ctx.S.page = 'settings'; tick(); // 切到别的大页面也算离开
  assert.equal(TM.playing, false); assert.equal(TM.resume, true);
  ctx.S.page = 'flow';
  ctx.teamPage(); assert.equal(TM.playing, true);
  ctx.ACTS['tm-play'](); // 自己点暂停
  on.delete('tm-page'); on.add('tm-page'); ctx.teamPage();
  assert.equal(TM.playing, false, '暂停着的回来还是暂停'); assert.equal(TM.step, 2);
});
