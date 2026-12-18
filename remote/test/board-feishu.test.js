'use strict';
const { gitRepo } = require('./helpers/git-fixture.js');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const makeApp = require('../feishu-app.js');
const makeBoard = require('../board.js');
const makeFlow = require('../flow.js');
const { testWindow } = require('./fixtures/window.js');

const DAY = 86400e3, DESKTOP = '请到电脑控制台操作';
const LIMIT = '今天的看板卡片已到上限，其余请到电脑看';
const owner = 'owner', secret = 'fixture-app-secret';
function fixture(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'board-phone-')));
  const conf = path.join(home, '.config', 'vpsc'), file = path.join(conf, 'feishu-app.json');
  fs.mkdirSync(conf, { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ owner, secret, appId: 'cli_fake', binding: 'first' }));
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 }));
  const messages = [], chats = [], tickets = new Map();
  const f = { home, conf, messages, chats, tickets, active: true, extra: [], time: Date.UTC(2026, 10, 30, 15, 30) };
  f.add = (n, fields) => {
    const id = 'BD-' + n, ticket = { id, title: '需求 ' + n, version: 1, status: 'triage', why: '等人确认',
      assignee: { kind: 'person', who: '我' }, candidates: [], ...fields };
    tickets.set(id, ticket);
    return ticket;
  };
  f.board = { handle(p, method, q, body, source) {
    assert.equal(source, 'feishu');
    assert.equal(method, 'GET');
    if (p === '/board/needs') return [200, { active: f.active, needs: [...tickets.values()].map(({ id, status, title, why }) =>
      ({ kind: 'board', id, status, title, why })).concat(f.extra) }];
    assert.equal(p, '/board/ticket');
    return tickets.has(q.get('id')) ? [200, tickets.get(q.get('id'))] : [404, {}];
  } };
  f.flow = { handle: () => [200, { live: 0, awaiting: 0, items: [] }] };
  const chat = { handle(p, method, q, body) {
    if (method === 'POST') chats.push(body());
    return [200, { id: 'chat' }];
  } };
  let seq = 0;
  const fetch = async (url, opts) => {
    let data;
    if (url.includes('/auth/')) data = { expire: 7200, tenant_access_token: 'tenant-secret' };
    else {
      assert.ok(url.includes('/messages?'));
      const req = JSON.parse(opts.body), content = JSON.parse(req.content), mid = 'om_' + (messages.length + 1);
      messages.push({ mid, uuid: req.uuid, content, type: req.msg_type });
      if (f.fail?.(content)) throw Error('投递中断');
      data = { data: { message_id: mid } };
    }
    return { ok: true, json: async () => ({ code: 0, ...data }) };
  };
  f.restart = () => {
    f.app?.stop();
    f.app = makeApp({ CONF_DIR: conf, board: f.board, flow: f.flow, chat, fetch, now: () => f.time });
  };
  f.restart();
  t.after(() => f.app.stop());
  f.state = () => JSON.parse(fs.readFileSync(file));
  f.setState = values => { fs.writeFileSync(file, JSON.stringify({ ...f.state(), ...values })); f.restart(); };
  f.tick = () => f.app.tick();
  f.msg = (text, fields, who = owner) => f.app.receive({ header: { event_type: 'im.message.receive_v1', event_id: 'm' + ++seq },
    event: { sender: { sender_type: 'user', sender_id: { open_id: who } },
      message: { chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text }), ...fields } } });
  f.click = async (value, who = owner) => (await f.app.receive({ header: { event_type: 'card.action.trigger', event_id: 'c' + ++seq },
    event: { operator: { open_id: who }, action: { value } } }))?.toast.content;
  f.last = () => messages.at(-1);
  f.body = () => f.last().content.elements?.[0].text.content ?? f.last().content.text;
  f.buttons = () => Object.fromEntries(f.last().content.elements.flatMap(e => (e.actions || []).map(b => [b.text.content, b.value])));
  return f;
}

function realBoard(f, options = {}) {
  const jobs = [];
  const board = makeBoard({ dir: path.join(f.conf, 'board'), now: () => f.time, projectDir: cwd => cwd,
    executors: ['codex'], nodeTarget() {}, jobs: () => jobs,
    create: async (fields, link) => {
      const job = { ...fields, ...link, id: 'job' + (jobs.length + 1), status: fields.node ? 'awaiting-start' : 'queued' };
      jobs.push(job); return job;
    }, ...options });
  f.board = board; f.restart();
  const call = (p, body, source = 'console', query) => board.handle('/board/' + p, body ? 'POST' : 'GET', new URLSearchParams(query), () => body, source);
  const ok = async (...args) => {
    const [code, result] = await call(...args);
    assert.equal(code, 200, result.error);
    return result;
  };
  const create = fields => ok('tickets', { ifVersion: 0, title: '读需求', cwd: f.home, ...fields });
  const get = id => ok('ticket', null, 'console', { id });
  const act = (t, action, fields, source) => ok('ticket', { id: t.id, ifVersion: t.version, action, ...fields }, source);
  return { board, jobs, call, ok, get, create, act };
}

test('推送使用状态和原因去重，十分钟到点发最新卡；失败跨重启按同一 UUID 重试', async t => {
  const f = fixture(t), item = f.add(1, { description: '📘'.repeat(201), issue: { number: 12 },
    lastRun: { executor: 'codex', verifyOk: true, add: 4, del: 2, amount: 0.03 } });
  f.fail = () => true;
  await assert.rejects(f.tick(), /飞书请求失败/);
  const first = f.last();
  assert.ok(!f.state().board?.count);
  item.why = '投递中断时的新进展'; item.version++;
  f.restart(); f.fail = null;
  await f.tick(); assert.equal(f.last().uuid, first.uuid); assert.deepEqual(f.last().content, first.content);
  assert.equal(f.last().content.header.title.content, 'BD-1 · 需求 1');
  assert.deepEqual(f.body().split('\n'), ['状态：待分拣', '等人确认', '指派：我', 'codex · 验收通过 · +4 / −2 · 花费 0.03', 'GitHub #12',
    '📘'.repeat(200), '详情和完成请到电脑控制台']);
  f.restart(); item.version++; await f.tick();
  item.why = '昨天的结论'; f.time += 599999; await f.tick();
  assert.equal(f.messages.length, 2);
  item.status = 'review'; item.why = '最新结论'; f.time++; await f.tick();
  assert.match(f.body(), /状态：待审\n最新结论/);
  f.time += DAY; await f.tick(); assert.equal(f.messages.length, 3);
  f.extra.push({ kind: 'signal-cap', id: 'risk', title: '信号到上限' }, { kind: 'github-cap', id: 'dev/demo', title: 'GitHub 到上限' });
  await f.tick();
  for (const m of f.messages.slice(-2)) assert.deepEqual(m.content.elements.map(e => e.tag), ['div']);
  await f.tick(); assert.equal(f.messages.length, 5);
});

test('北京午夜重置日配额，第四十张成功后重试一次上限提示；主动查询不占配额', async t => {
  const f = fixture(t);
  for (let i = 1; i <= 42; i++) f.add(i);
  f.fail = content => content.text === LIMIT;
  await assert.rejects(f.tick()); assert.equal(f.state().board.count, 40);
  const uuid = f.last().uuid; f.restart(); f.fail = null;
  await f.tick(); assert.equal(f.last().uuid, uuid); assert.equal(f.body(), LIMIT);
  await f.tick(); assert.equal(f.messages.length, 42);
  await f.msg('bd-42'); assert.equal(f.last().content.header.title.content, 'BD-42 · 需求 42');
  assert.equal(f.state().board.count, 40); assert.equal(f.state().board.messages[f.last().mid].id, 'BD-42');
  f.time += 1800e3; await f.tick(); assert.equal(f.state().board.count, 2);
  await f.tick(); assert.equal(f.messages.length, 45);
});

test('窗口签名开关、关推送后查前十张和进展，解绑和换应用清空投递记录', async t => {
  const f = fixture(t);
  f.flow = makeFlow({ HOME: f.home, CONF_DIR: f.conf, getFeishu: () => f.app }, { noTimers: true });
  f.restart();
  const sign = testWindow(f.conf), b = { action: 'feishu-app', id: 'board-off' };
  const change = body => f.flow.handle('/flow/window-action', 'POST', null, () => body, 'client');
  assert.equal(f.app.status().boardCards, true);
  assert.equal((await change(b))[0], 403);
  assert.equal((await change({ ...sign(b), id: 'board-on' }))[0], 403);
  assert.equal((await change(sign(b)))[1].boardCards, false);
  f.restart();
  for (let i = 1; i <= 12; i++) f.add(i);
  await f.app.notification({ ev: 'Flow', sid: 'BD-1', msg: '等你核对' });
  await f.tick(); assert.equal(f.messages.length, 0);
  await f.msg('看板'); assert.equal(f.body().split('\n').length, 11);
  assert.match(f.body(), /^BD-1 · 需求 1 · 等人确认[\s\S]*BD-10 · 需求 10 · 等人确认\n发单号看详情$/);
  await f.msg('BD-999'); assert.equal(f.body(), '没有这张单');
  await f.msg('进展'); assert.match(f.body(), /\n看板：需要你处理 12 张$/);
  f.active = false;
  await f.msg('进展'); assert.doesNotMatch(f.body(), /看板/);
  await f.msg('看板 修改白名单'); assert.equal(f.body(), DESKTOP);
  assert.equal((await change(sign({ ...b, id: 'board-on' })))[1].boardCards, true);
  f.active = true; await f.tick(); assert.equal(f.state().board.count, 12);
  f.tickets.clear(); await f.msg('看板'); assert.equal(f.body(), '看板上没有要你处理的单');
  f.app.configure({ id: 'unbind' }); assert.equal(f.state().board, undefined);
  f.setState({ board: { sent: { 'BD-2': {} } } });
  f.app.configure({ id: 'save', appId: 'cli_other', secret }); assert.equal(f.state().board, undefined);
});

test('按钮按标签通过率取前三位，验签、一次性、熔断和节点开跑都在正常入口生效', async t => {
  const f = fixture(t), b = realBoard(f, { members: async () => ({ list: [], stats: new Map([
    ['甲', { byLabel: { UI: { passRate: 0.5 } } }], ['乙', { byLabel: { UI: { passRate: 1 } } }],
    ['丙', { byLabel: { 数据: { passRate: 1 } } }]]) }) });
  for (const name of ['丙', '丁', '甲', '乙', '停用']) await b.ok('members', { action: 'create', name, executor: 'codex',
    enabled: name !== '停用', ...(name === '乙' && { node: 'home-pc', project: 'demo' }) });
  let ticket = await b.create({ labels: ['UI'] });
  await f.msg(ticket.id);
  const buttons = f.buttons();
  assert.deepEqual(Object.keys(buttons), ['收下', '指派给 乙', '指派给 甲', '指派给 丙', '我来']);
  assert.equal(await f.click(buttons['收下'], 'else'), undefined);
  assert.equal(await f.click({ ...buttons['收下'], ifVersion: 8 }), '卡片已失效');
  assert.equal(await f.click({ ...buttons['我来'], extra: { kind: 'master' } }), '卡片已失效');
  assert.equal(await f.click(buttons['收下']), '已处理');
  assert.equal((await b.get(ticket.id)).status, 'todo');
  f.restart(); assert.equal(await f.click(buttons['收下']), '已处理过这个按钮');
  assert.equal(await f.click(buttons['我来']), '单已变化，已发新卡片');
  assert.equal(f.state().board.count, 1);
  assert.equal(f.buttons()['收下'], undefined);
  assert.equal(await f.click(f.buttons()['我来']), '已处理');
  ticket = await b.get(ticket.id); assert.deepEqual(ticket.assignee, { kind: 'person', who: '我' });
  await f.msg(ticket.id); assert.equal(f.buttons()['我来'], undefined);
  const nodeButton = f.buttons()['指派给 乙'];
  assert.equal(await f.click({ ...nodeButton, extra: { member: '乙', who: 'codex', kind: 'executor' } }), '请到电脑控制台允许开跑');
  ticket = await b.get(ticket.id); assert.equal(ticket.assignee.member, '乙');
  assert.equal(ticket.runs.at(-1).status, 'awaiting-start');
  await f.msg(ticket.id); assert.match(f.body(), /请到电脑控制台允许开跑/); assert.deepEqual(f.buttons(), {});
  f.time += DAY; assert.equal(await f.click(buttons['指派给 甲']), '卡片已失效');
  // 交替发言触发现成的熔断规则，验证卡片与写入口看到的是同一个状态。
  ticket = await b.create();
  for (let i = 0; i < 6; i++) ticket = await b.act(ticket, 'comment', { text: '跟进' }, i % 2 ? 'client' : 'mcp');
  assert.equal(ticket.fused, true); await f.msg(ticket.id); assert.deepEqual(f.buttons(), {});
  assert.match(f.body(), /已熔断，请到电脑处理/);
  const denied = await b.call('ticket', { action: 'assign', assignee: { kind: 'executor', member: '甲', who: 'codex' },
    id: ticket.id, ifVersion: ticket.version }, 'feishu');
  assert.deepEqual(denied, [403, { error: DESKTOP }]);
});

test('回卡评论是人的回复，识别父或根消息，检查全文凭据和字数，已结束与过期均不写入', async t => {
  const f = fixture(t); let configured = '';
  const b = realBoard(f, { containsSecret: s => configured && s.includes(configured) });
  let ticket = await b.create({ assignee: { kind: 'person', who: '本人' }, description: '原描述' + '甲'.repeat(201) + '保密串' });
  configured = '保密串'; await f.tick(); assert.doesNotMatch(f.body(), /原描述|保密串/);
  const mid = f.last().mid; f.restart();
  ticket = await b.act(ticket, 'wait', { kind: 'reply', who: 'person', wake: 'person', deadline: f.time + 3600e3 });
  const reply = text => f.msg(text, { parent_id: '普通消息', root_id: mid });
  for (const text of ['token=example', configured, secret]) {
    await reply(text); assert.equal(f.body(), '消息里像有凭据，没记录');
  }
  await reply('字'.repeat(2001)); assert.match(f.body(), /2000/);
  assert.equal((await b.get(ticket.id)).version, ticket.version);
  await reply('@codex @abc @xyz 我已确认'); assert.equal(f.body(), '已记到 BD-1');
  ticket = await b.get(ticket.id);
  assert.equal(ticket.wakes[0].reason, 'met'); assert.equal(ticket.runs.length, 0);
  const c = ticket.comments.find(c => c.type === 'comment');
  assert.equal(c.by, 'person'); assert.equal(c.source, 'feishu'); assert.deepEqual(c.mentions, []);
  await f.msg('📘'.repeat(2000), { parent_id: mid }); assert.equal(f.body(), '已记到 BD-1');
  ticket = await b.act(await b.get(ticket.id), 'cancel'); await reply('确认');
  assert.equal(f.body(), 'BD-1 已结束，请到电脑查看'); assert.equal((await b.get(ticket.id)).version, ticket.version);
  await f.msg('普通私聊', { parent_id: '不是看板卡片' });
  f.time += 7 * DAY; await reply('过期回复');
  assert.deepEqual(f.chats.map(c => c.text), ['普通私聊', '过期回复']);
  await f.tick(); assert.ok(!f.state().board.messages[mid]);
});

test('飞书读写白名单和来源标记，外部自称飞书不能成为人的回复', async t => {
  const f = fixture(t), b = realBoard(f);
  let ticket = await b.create();
  const data = { id: ticket.id, ifVersion: ticket.version };
  const deny = async (...args) => assert.deepEqual(await b.call(...args), [403, { error: DESKTOP }]);
  for (const p of ['needs', 'tickets', 'ticket']) await b.ok(p, null, 'feishu', data);
  for (const source of ['client', 'mcp']) await deny('needs', null, source, { source: 'feishu' });
  for (const route of ['github', 'members', 'signals', 'other']) {
    await deny(route, {}, 'feishu'); await deny(route, null, 'feishu');
  }
  await deny('tickets', data, 'feishu');
  for (const action of ['done', 'cancel', 'update', 'link', 'wait', 'unwait', 'node-approve']) await deny('ticket', { ...data, action }, 'feishu');
  for (const status of ['done', 'doing', 'review', 'blocked', 'cancelled']) await deny('ticket', { ...data, action: 'move', status }, 'feishu');
  for (const assignee of [{ kind: 'master' }, { kind: 'none' }, { kind: 'executor', who: 'codex' }])
    await deny('ticket', { ...data, action: 'assign', assignee }, 'feishu');
  ticket = await b.act(ticket, 'move', { status: 'todo' }, 'feishu');
  await deny('ticket', { ...data, ifVersion: ticket.version, action: 'move', status: 'todo' }, 'feishu');
  ticket = await b.act(ticket, 'assign', { assignee: { kind: 'person' } }, 'feishu');
  await deny('ticket', { ...data, ifVersion: ticket.version, action: 'assign', assignee: { kind: 'person' } }, 'feishu');
  assert.ok(ticket.comments.every(c => c.source === 'feishu' && c.by === 'person'));
  ticket = await b.act(ticket, 'wait', { kind: 'reply', who: 'person', deadline: f.time + 600e3 });
  ticket = await b.act(ticket, 'comment', { text: '伪造来源', source: 'feishu', by: 'person' }, 'client');
  assert.equal(ticket.wakes[0].status, 'waiting'); assert.equal(ticket.comments.at(-1).source, 'client');
  assert.equal(ticket.comments.at(-1).by, 'agent');
});

test('真实补丁沿用手机风险检查：旧卡补发、低风险手动合入留待审，拒绝走原工作流', { skip: process.platform === 'win32' }, async t => {
  const f = fixture(t), repo = path.join(f.home, 'repo');
  fs.mkdirSync(repo);
  const file = path.join(repo, 'note');
  const patch = gitRepo(repo, { note: 'before\n' }, { autocrlf: false, patch: { note: 'after\n' } });
  const sha256 = require('node:crypto').createHash('sha256').update(patch).digest('hex');
  const b = realBoard(f);
  let ticket = await b.create({ cwd: repo, assignee: { kind: 'executor', who: 'codex' } });
  ticket = await b.act(ticket, 'move', { status: 'todo' });
  const job = Object.assign(b.jobs[0], { root: repo, status: 'awaiting', sha256, verify: 'npm test',
    files: [{ path: 'note', add: 1, del: 1 }], verifyResult: { code: 0 }, needsApproval: true, log: '' });
  await b.board.onRun(job);
  const flow = makeFlow({ HOME: f.home, CONF_DIR: f.conf, getFeishu: () => f.app }, { noTimers: true });
  flow._t.jobs().push(job);
  fs.writeFileSync(path.join(f.conf, 'flow', job.id + '.patch'), patch);
  const [code] = await flow.handle('/flow/config', 'POST', null, () => ({ dir: repo, verify: job.verify }), 'console');
  assert.equal(code, 200);
  f.flow = f.board = flow; f.restart();
  const summary = await flow.handle('/flow/summary', 'GET', new URLSearchParams(), null, 'feishu');
  assert.ok(summary[1].needs.every(n => n.kind !== 'board'));
  await f.app.notification({ ev: 'Flow', sid: job.id, msg: '等你批准' });
  assert.equal(f.messages.length, 0);
  await f.tick(); assert.match(f.body(), /codex · 验收通过 · \+1 \/ −1/);
  const approve = f.buttons()['批准'];
  await b.act(await b.get(ticket.id), 'comment', { text: '请看更新', trigger: 'none' });
  assert.equal(await f.click(approve), '单已变化，已发新卡片');
  assert.equal(f.state().board.count, 2);
  assert.equal(f.buttons()['批准'].ifVersion, (await b.get(ticket.id)).version);
  job.risk = ['需窗口复核'];
  assert.equal(await f.click(f.buttons()['批准']), DESKTOP);
  job.risk = []; job.status = 'conflict';
  await f.msg(ticket.id); assert.equal(f.buttons()['批准'], undefined); assert.match(f.body(), /有风险项，请到电脑批准：有冲突/);
  assert.equal(await f.click(f.buttons()['拒绝']), '已处理'); assert.equal(job.status, 'rejected');
  job.status = 'awaiting'; await b.board.onRun(job);
  await f.msg(ticket.id);
  assert.equal(await f.click(f.buttons()['批准']), '已合入，完成请到电脑确认');
  assert.equal(job.status, 'applied'); assert.equal(job.boardManual, true);
  assert.equal(fs.readFileSync(file, 'utf8'), 'after\n'); assert.equal((await b.get(ticket.id)).status, 'review');
  // 剪掉工作流的旧任务后，历史卡片仍有验收和行数，已无补丁可批。
  flow._t.jobs().pop(); await f.msg(ticket.id);
  assert.match(f.body(), /验收通过 · \+1 \/ −1/); assert.equal(f.buttons()['批准'], undefined);
});

test('旧卡补发失败重启后重试，已满额时保留每日上限；主动查单保留最近 500 个消息 ID', async t => {
  const f = fixture(t), b = realBoard(f);
  let ticket = await b.create({ assignee: { kind: 'person', who: '我' } }); await f.tick();
  const btn = f.buttons()['收下'];
  ticket = await b.act(ticket, 'comment', { text: '新进展' });
  f.fail = () => true;
  assert.match(await f.click(btn), /飞书请求失败/); const failed = f.last();
  // 第一次发送可能已经送达。重启后若用同一 UUID 拼新卡片，飞书去重后显示的按钮版本就会与本地不符。
  const changed = await b.act(ticket, 'comment', { text: '重试前又有进展' });
  f.restart(); f.fail = null; await f.tick();
  assert.equal(f.last().uuid, failed.uuid); assert.deepEqual(f.last().content, failed.content);
  assert.equal(f.state().board.count, 2);
  assert.equal(f.buttons()['收下'].ifVersion, ticket.version);
  const messages = Object.fromEntries(Array.from({ length: 500 }, (_, i) => ['old_' + i, { at: f.time, id: ticket.id }]));
  f.setState({ board: { ...f.state().board, count: 40, messages } });
  const stale = f.buttons()['收下']; await b.act(changed, 'comment', { text: '再更新' });
  assert.match(await f.click(stale), /单已变化.*上限/); assert.equal(f.body(), LIMIT);
  await f.msg(ticket.id);
  const saved = f.state().board; assert.equal(saved.count, 40);
  assert.equal(Object.keys(saved.messages).length, 500);
  assert.ok(!saved.messages.old_0 && saved.messages.old_1);
  assert.equal(saved.messages[f.last().mid].id, ticket.id);
});

test('十分钟只压同一状态的原因变化，状态变了立刻发；手机批不了的运行不给批准按钮并写明原因', async t => {
  const f = fixture(t), item = f.add(1, { status: 'doing', why: '在跑' });
  await f.tick(); assert.equal(f.messages.length, 1);
  item.why = '跑到一半'; item.version++; f.time += 60e3; await f.tick();
  assert.equal(f.messages.length, 1, '同一状态 10 分钟内不重发');
  Object.assign(item, { status: 'review', why: '做完待审', version: item.version + 1,
    lastRun: { id: 'job1', executor: 'opencode', status: 'awaiting', sha256: 'a'.repeat(64), phoneBlock: ['没设置验收命令，无法确认改动是否通过测试'] } });
  f.time += 60e3; await f.tick();
  assert.equal(f.messages.length, 2, '状态变成待审立刻发');
  assert.match(f.body(), /有风险项，请到电脑批准：没设置验收命令/);
  assert.equal(f.buttons()['批准'], undefined); assert.ok(f.buttons()['拒绝']);
  item.lastRun = { ...item.lastRun, phoneBlock: [] }; item.version++;
  await f.msg('BD-1');
  assert.ok(f.buttons()['批准']); assert.doesNotMatch(f.body(), /有风险项/);
});
