'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const createCodeSession = require('../code-session.js');

const png = Buffer.from('89504e470d0a1a0a', 'hex');
const hour = 3600000;

function fixture(t, prepare = () => {}, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'code-storage-'));
  const staged = path.join(dir, 'code-attach', '_staged');
  const sessions = path.join(dir, 'flow', 'code-sessions');
  const state = { now: Date.now(), dir, staged, sessions };
  prepare(state);
  const cs = createCodeSession({ HOME: dir, CONF_DIR: dir, now: () => state.now, ...options });
  t.after(async () => { await cs.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const call = (endpoint, args = {}, body = null) => cs.handle('/flow/code/' + endpoint, body ? 'POST' : 'GET',
    new URLSearchParams(args), typeof body === 'function' ? body : async () => body, 'console');
  return Object.assign(state, { cs, call, upload: (buf = png) => call('attach', {}, buf),
    preview: aid => call('attach', { aid }), post: body => call('session', {}, body) });
}

test('改名写盘期间从节点终端补回的对话和终端关闭状态，不会被局部保存回滚或被全量保存抹掉', async t => {
  const id = 'cstermrace';
  let imported, importReply;
  const appended = new Promise(resolve => { imported = resolve; });
  const h = fixture(t, ({ sessions }) => {
    fs.mkdirSync(sessions, { recursive: true });
    fs.writeFileSync(path.join(sessions, id + '.json'), JSON.stringify({
      id, env: 'node:worker', node: 'worker', project: 'app', cwd: '/project', executor: 'claude', title: '旧名字',
      nodeTerm: { sid: 'sid', offset: 42 }, n: 1, msgs: [{ n: 1, role: 'user', text: '旧对话' }], turns: [],
    }));
  }, {
    getNodes: () => [{ name: 'worker', online: true, codeTerminal: true }],
    nodes: { codeRead: async (node, req) => {
      assert.deepEqual([node, req.kind, req.offset], ['worker', 'term-import', 42]);
      return { rows: [{ role: 'user', text: '终端问' }, { role: 'assistant', text: '终端答' }] };
    } },
    redact: text => { if (text === '终端答') imported(); return text; },
    renameFile: async (src, dst) => {
      if (!importReply) {
        // 改名已序列化，在原子替换前补回对话。最后一条消息写入和全量保存入队在同一同步段。
        h.now += 20;
        importReply = h.post({ action: 'terminal-import', id });
        await Promise.race([appended, importReply]);
        assert.equal(h.cs._t.sessions.get(id).n, 3);
      }
      fs.renameSync(src, dst);
    },
  });
  const [status, result] = await h.post({ action: 'rename', id, title: '新名字' });
  assert.equal(status, 200, result.error);
  const [rc, reply] = await importReply;
  assert.equal(rc, 200, reply.error);
  for (const s of [h.cs._t.sessions.get(id), JSON.parse(fs.readFileSync(path.join(h.sessions, id + '.json')))]) {
    assert.deepEqual(s.msgs.map(m => m.text), ['旧对话', '终端问', '终端答']);
    assert.equal(s.n, 3);
    assert.equal(s.title, '新名字');
    assert.equal(s.upd, h.now);
    assert.equal(s.nodeTerm, undefined);
  }
});

test('局部保存保留其他窗口的磁盘字段，也不清掉内存里后改的同名字段、删除操作和待保存标记', async t => {
  const h = fixture(t), id = 'csownedsave';
  const s = { id, cwd: h.dir, title: '本次', _titleDirty: true, beforePlanMode: undefined, msgs: [], turns: [] };
  h.cs._t.sessions.set(id, s);
  const file = path.join(h.sessions, id + '.json');
  fs.mkdirSync(h.sessions, { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ ...s, title: '旧', beforePlanMode: 'auto', pinned: true, terminalPid: 7 }));
  const partial = h.cs.soloApi.save(s, ['title', 'beforePlanMode', 'upd']);
  s.title = '后来改的';
  s.beforePlanMode = 'ask';
  s.queueHold = s._queueHoldDirty = true;
  await partial;
  const disk = JSON.parse(fs.readFileSync(file));
  assert.deepEqual([disk.title, disk.pinned, disk.terminalPid], ['本次', true, 7]);
  assert.ok(!Object.hasOwn(disk, 'beforePlanMode'));
  assert.equal(s.terminalPid, undefined);
  assert.deepEqual([s.title, s.beforePlanMode, s._titleDirty, s._queueHoldDirty], ['后来改的', 'ask', true, true]);
  await h.cs.soloApi.save(s, null);
  const saved = JSON.parse(fs.readFileSync(file));
  assert.deepEqual([saved.title, saved.beforePlanMode, saved.queueHold, saved.pinned], ['后来改的', 'ask', true, true]);
  assert.equal(saved.terminalPid, undefined);
  assert.ok(!Object.keys(saved).some(k => k.endsWith('Dirty')));
});

test('局部保存队列时取回草稿，已排队的全量保存不能把取走的消息添回来', async t => {
  const id = 'csqueuerace';
  let full, take, removed;
  const changed = new Promise(resolve => { removed = resolve; });
  const h = fixture(t, undefined, {
    renameFile: async (src, dst) => {
      if (!full) {
        // 旧队列已序列化。全量保存排在它之后、取回动作的局部保存之前。
        full = h.cs.soloApi.save(s, null);
        take = h.post({ action: 'unqueue', id, qid: 'first' });
        await Promise.race([changed, take]);
        assert.deepEqual(s.queue.map(q => q.qid), ['second']);
      }
      fs.renameSync(src, dst);
    },
  });
  const s = { id, cwd: h.dir, msgs: [], turns: [], queue: [{ qid: 'first' }, { qid: 'second' }] };
  h.cs._t.sessions.set(id, s);
  const file = path.join(h.sessions, id + '.json');
  fs.mkdirSync(h.sessions, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(s));
  Object.defineProperty(s.queue, 'splice', { value(...args) {
    const result = Array.prototype.splice.apply(this, args);
    removed();
    return result;
  } });
  s._queueDirty = true;
  await h.cs.soloApi.save(s, ['queue', 'upd']);
  await full;
  const afterFull = s.queue.map(q => q.qid);
  const [status, result] = await take;
  assert.equal(status, 200, result.error);
  assert.deepEqual(afterFull, ['second']);
  assert.deepEqual(s.queue.map(q => q.qid), ['second']);
  assert.equal(s._queueDirty, undefined);
  await h.cs.soloApi.save(s, null);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)).queue, [{ qid: 'second' }]);
});

test('图片暂存恰好到期后不能再预览或发送，文件为私有，后续上传回收旧图', async t => {
  const h = fixture(t);
  const [code, r] = await h.upload();
  assert.equal(code, 200);
  const file = path.join(h.staged, r.aid + '.png');
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  h.now += hour - 1;
  assert.equal((await h.preview(r.aid))[0], 200);
  h.now++;
  assert.equal((await h.preview(r.aid))[0], 404);
  assert.equal((await h.post({ action: 'send', images: [r.aid] }))[0], 410);
  assert.equal((await h.upload())[0], 200);
  assert.equal(fs.existsSync(file), false);
});

test('共用张数上限，预留并发写入的名额，容量不足时不移除原队列项', async t => {
  const h = fixture(t);
  for (let i = 0; i < 63; i++) assert.equal((await h.upload())[0], 200);
  const replies = await Promise.all([h.upload(), h.upload(), h.upload()]);
  assert.deepEqual(replies.map(r => r[0]).sort(), [200, 429, 429]);
  assert.equal(fs.readdirSync(h.staged).length, 64);
  const id = 'cstest0001', aid = 'im-' + '8'.repeat(16);
  const item = { qid: 'q', text: '保留', images: [{ aid, name: 'a.png', size: png.length, mime: 'image/png' }] };
  const s = { id, cwd: h.dir, queue: [item], msgs: [], turns: [], queueHold: true };
  h.cs._t.sessions.set(id, s);
  const dir = path.join(h.dir, 'code-attach', id);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, aid + '.png'), png, { mode: 0o600 });
  for (const action of ['queue-take', 'unqueue']) {
    const [code, result] = await h.post({ action, id, i: 0 });
    assert.equal(code, 429, result.error);
    assert.deepEqual(s.queue, [item]);
  }
  h.now += hour;
  const [code, r] = await h.post({ action: 'queue-take', id, i: 0 });
  assert.equal(code, 200, r.error);
  assert.deepEqual(r.taken.images, item.images);
  assert.equal((await h.preview(aid))[0], 200);
});

test('取回排队图片时后续图片不可用或队列写盘失败，原消息、原图和已有暂存文件都保留', async t => {
  const h = fixture(t), id = 'csphotos01';
  const images = ['1', '2'].map(n => ({ aid: 'im-' + n.repeat(16), name: n + '.png', mime: 'image/png', size: png.length }));
  const item = { qid: 'img', text: '暂缓发送', images };
  const s = { id, cwd: h.dir, queue: [item], msgs: [], turns: [], queueHold: true, upd: 123 };
  h.cs._t.sessions.set(id, s);
  const dir = path.join(h.dir, 'code-attach', id);
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(h.staged);
  const name = ref => ref.aid + '.png';
  for (const ref of images) fs.writeFileSync(path.join(dir, name(ref)), png);
  const conflict = path.join(h.staged, name(images[1]));
  fs.writeFileSync(conflict, '已有暂存');
  const take = () => h.post({ action: 'queue-take', id, i: 0 });
  const original = () => {
    assert.deepEqual(s.queue, [item]);
    assert.equal(s.upd, 123);
    for (const ref of images) assert.deepEqual(fs.readFileSync(path.join(dir, name(ref))), png);
  };
  assert.notEqual((await take())[0], 200);
  original();
  assert.equal(fs.readFileSync(conflict, 'utf8'), '已有暂存');
  assert.deepEqual(fs.readdirSync(h.staged), [name(images[1])]);
  fs.renameSync(conflict, path.join(h.dir, 'saved'));
  const failed = t.mock.method(fs.promises, 'writeFile', async () => { throw Error('模拟磁盘满'); });
  assert.notEqual((await take())[0], 200);
  failed.mock.restore();
  original();
  assert.deepEqual(fs.readdirSync(h.staged), []);
  const [code, r] = await take();
  assert.equal(code, 200, r.error);
  assert.deepEqual(r.taken.images, images);
  assert.deepEqual(fs.readdirSync(dir), []);
  for (const ref of images) {
    assert.equal((await h.preview(ref.aid))[0], 200);
    if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(h.staged, name(ref))).mode & 0o777, 0o600);
  }
});

test('启动时只清可识别的过期暂存文件，未到期的孤儿文件仍占字节额度，旧 aid 失效', async t => {
  const aid = 'im-' + '1'.repeat(16), old = 'im-' + '2'.repeat(16) + '.jpg';
  const h = fixture(t, ({ staged }) => {
    fs.mkdirSync(staged, { recursive: true });
    const fresh = path.join(staged, aid + '.png');
    fs.writeFileSync(fresh, png);
    fs.truncateSync(fresh, 64 * 1024 * 1024); // 稀疏文件
    for (const n of [old, 'other.png', 'im-1234.jpg', 'im-' + 'a'.repeat(16) + '.txt']) {
      const file = path.join(staged, n);
      fs.writeFileSync(file, 'test');
      fs.utimesSync(file, 0, 0);
    }
  });
  assert.equal(fs.existsSync(path.join(h.staged, old)), false);
  assert.equal(fs.readdirSync(h.staged).length, 4);
  assert.equal((await h.preview(aid))[0], 404);
  assert.equal((await h.upload())[0], 429);
});

test('并发收图有上限，写文件失败会释放预留名额', async t => {
  const h = fixture(t);
  let finish;
  const wait = new Promise(resolve => { finish = resolve; });
  const pending = Array.from({ length: 8 }, () => h.call('attach', {}, () => wait));
  assert.equal((await h.upload())[0], 429);
  finish(png);
  assert.ok((await Promise.all(pending)).every(r => r[0] === 200));
  const mock = t.mock.method(fs.promises, 'open', async () => { throw Error('disk'); });
  for (let i = 0; i < 64; i++) assert.match((await h.upload())[1].error, /disk/);
  mock.mock.restore();
  assert.equal((await h.upload())[0], 200);
});

test('不再上传仍会定期清理暂存，关闭会话模块时注销定时器', async t => {
  let tick, cleared = false;
  const timer = { unref() {} };
  const interval = t.mock.method(global, 'setInterval', (fn, ms) => {
    assert.equal(ms, 60000);
    tick = fn;
    return timer;
  });
  const h = fixture(t);
  interval.mock.restore();
  const clear = global.clearInterval;
  t.mock.method(global, 'clearInterval', value => {
    if (value === timer) cleared = true;
    else clear(value);
  });
  assert.equal((await h.upload())[0], 200);
  h.now += hour;
  tick();
  assert.deepEqual(fs.readdirSync(h.staged), []);
  await h.cs.close();
  assert.ok(cleared);
});

test('R1211-P4 命令只读普通 Markdown 的开头，缓存按目录限长且仍可主动失效', async t => {
  const h = fixture(t), dir = path.join(h.dir, '.codex', 'prompts'), file = path.join(dir, 'ship.md');
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.join(dir, 'folder.md'));
  fs.writeFileSync(file, '---\ndescription: 发布前检查\n---\n');
  fs.truncateSync(file, 2 * 1024 * 1024);
  const read = fs.readSync, whole = fs.readFileSync;
  let bytes = 0;
  t.mock.method(fs, 'readSync', (fd, ...args) => { const n = read(fd, ...args); bytes += n; return n; });
  t.mock.method(fs, 'readFileSync', (f, ...args) => { assert.notEqual(f, file); return whole(f, ...args); });
  const [code, data] = await h.call('commands', { executor: 'codex' });
  assert.equal(code, 200);
  assert.deepEqual(data.commands, [{ name: 'prompts:ship', src: 'file', desc: '发布前检查' }]);
  assert.ok(bytes > 0 && bytes <= 8192);
  const args = n => ({ env: 'node:abc', executor: 'claude', cwd: 'dir' + n });
  for (let i = 0; i < 200; i++) h.cs._t.rememberCommands(args(i), { commands: [{ name: 'test' }] });
  assert.equal((await h.call('commands', args(0)))[1].source, 'none');
  assert.equal((await h.call('commands', args(199)))[1].source, 'session');
  h.cs.invalidateCommands();
  assert.equal((await h.call('commands', args(199)))[1].source, 'none');
});

test('R1211-B11 自动精简保留排队项和正在写的会话，删除成功再释放事件与附件，失败可重试', async t => {
  const h = fixture(t), { sessions, sessionEvents, pruneOldSessions } = h.cs._t;
  fs.mkdirSync(h.sessions, { recursive: true });
  const id = n => 'cs12345678' + n, file = n => path.join(h.sessions, id(n) + '.json');
  for (let i = 0; i < 202; i++) {
    const s = { id: id(i), upd: i, env: 'node:demo', pinned: i >= 4, queue: i === 0 ? [{ text: '稍后再发' }] : [], queueHold: true };
    sessions.set(s.id, s);
    sessionEvents.set(s.id, { list: [] });
    if (i < 4) fs.writeFileSync(file(i), JSON.stringify(s));
  }
  const attachments = [0, 1, 2, 3].map(i => path.join(h.dir, 'code-attach', id(i)));
  for (const folder of attachments) fs.mkdirSync(folder, { recursive: true });
  const remove = fs.rmSync;
  const mock = t.mock.method(fs, 'rmSync', (f, opts) => {
    if (f === file(1)) throw Object.assign(Error('忙'), { code: 'EBUSY' });
    return remove(f, opts);
  });
  pruneOldSessions(id(3));
  mock.mock.restore();
  assert.equal(sessions.size, 201);
  assert.ok(!sessionEvents.has(id(2)) && !sessions.has(id(2)) && !fs.existsSync(file(2)));
  for (const i of [0, 1, 3]) {
    assert.ok(sessions.has(id(i)) && sessionEvents.has(id(i)));
    assert.ok(fs.existsSync(file(i)) && fs.existsSync(attachments[i]));
  }
  pruneOldSessions(id(3));
  assert.equal(sessions.size, 200);
  assert.ok(!fs.existsSync(file(1)) && !sessionEvents.has(id(1)));
  assert.equal(sessions.get(id(0)).queue[0].text, '稍后再发');
  const until = Date.now() + 2000;
  while (Date.now() < until && fs.existsSync(attachments[2])) await new Promise(resolve => setImmediate(resolve));
  assert.equal(fs.existsSync(attachments[2]), false);
});

test('服务重启时 Code 不会清空原本等待自动发送的队列', async t => {
  const id = 'csrestart1', text = '不要丢掉结尾'.repeat(100);
  const h = fixture(t, ({ sessions, dir }) => {
    fs.mkdirSync(sessions, { recursive: true });
    fs.writeFileSync(path.join(sessions, id + '.json'), JSON.stringify({ id, cwd: dir, queue: [{ text }], msgs: [], turns: [] }));
  });
  const d = h.cs._t.sessions.get(id);
  assert.equal(d.queueHold, true); assert.equal(d.queue[0].text, text);
  assert.match(d.msgs.at(-1).text, /草稿箱/);
});

test('会话摘要只按实际完成的轮次标记上手进度', async t => {
  const h = fixture(t), id = 'csfirstok';
  const s = { id, executor: 'codex', cwd: h.dir, msgs: [], upd: 1,
    turns: [{ n: 1, status: 'failed' }, { n: 2, status: 'stopped' }] };
  h.cs._t.sessions.set(id, s);
  const done = async () => (await h.call('sessions'))[1].list.find(x => x.id === id).hasCompletedTurn;
  assert.ok(!await done());
  s.turns.push({ n: 3, status: 'completed' }, { n: 4, status: 'running' });
  assert.equal(await done(), true);
  s.turns = 4;
  assert.equal(await done(), false, '轮次详情缺失不能打勾，也不能影响整个会话列表');
});

test('另一窗口已更新会话时，旧的撤销、退回、编辑、分叉、带回和删除请求不再执行', async t => {
  const h = fixture(t), id = 'csrevision', msg = { n: 1, role: 'user', text: '旧内容' };
  const s = { id, cwd: h.dir, msgs: [msg], turns: [], upd: 2 };
  h.cs._t.sessions.set(id, s);
  for (const action of ['revert-file', 'revert-turn', 'rewind', 'edit-restart']) {
    const [status, d] = await h.call('revert', {}, { id, expectUpd: 1, action });
    assert.equal(status, 409); assert.match(d.error, /重新核对/);
    assert.deepEqual(s.msgs, [msg]);
  }
  for (const action of ['fork', 'bring-back', 'delete']) {
    const [status, d] = await h.post({ id, expectUpd: 1, action });
    assert.equal(status, 409); assert.match(d.error, /重新核对/);
    assert.equal(h.cs._t.sessions.get(id), s);
  }
  // 一轮结束后后台补来用量明细（upd 1 → 2）：页面停刷后拿着 1 来撤销不算过期；更早的 0 照旧挡
  s.ctxBump = { from: 1, to: 2 };
  const [, ok] = await h.call('revert', {}, { id, expectUpd: 1, action: 'revert-file', path: 'x.txt' });
  assert.doesNotMatch(String(ok.error || ''), /重新核对/);
  const [old] = await h.call('revert', {}, { id, expectUpd: 0, action: 'revert-file', path: 'x.txt' });
  assert.equal(old, 409);
});

test('分叉能否用独立副本取决于该轮是否有存底，不能仅凭目录类型判断', async t => {
  const h = fixture(t), id = 'cscopyinfo';
  const s = { id, executor: 'codex', cwd: h.dir, msgs: [], upd: 1, isGit: true, baseCommit: '起点',
    turns: [{ n: 1, endedAt: 1 }, { n: 2, endedAt: 2, endCommit: '存底' }] };
  h.cs._t.sessions.set(id, s);
  const [status, d] = await h.call('session', { id });
  assert.equal(status, 200, d.error); assert.deepEqual(d.turns.map(x => x.forkCopy), [false, true]);
  delete s.baseCommit;
  assert.deepEqual((await h.call('session', { id }))[1].turns.map(x => x.forkCopy), [false, false]);
});
