'use strict';
// 2e ① B1 界面：外部步骤 / 告知卡、忽略压 5 秒可撤回、最近忽略能重开（验收标准 docs/acceptance/loop-2e-edit-needs.md）
const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const page = name => fs.readFileSync(require.resolve('../../local/public/' + name), 'utf8');
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function fixture() {
  const requests = [], timers = new Map(), toasts = [];
  let seq = 0;
  const mkEl = () => {
    const handlers = {}, el = { className: '', innerHTML: '', attrs: {}, removed: false, handlers,
      setAttribute(k, v) { el.attrs[k] = v; }, remove() { el.removed = true; },
      querySelector: () => ({ addEventListener: (ev, fn) => { handlers[ev] = fn; } }) };
    return el;
  };
  const box = { append: el => toasts.push(el) };
  const context = vm.createContext({
    $: sel => (sel === '#toasts' ? box : null), ACTS: {}, Element: class {}, URL,
    document: { addEventListener() {}, createElement: mkEl, body: box }, store: { get: (_, def) => def },
    setInterval() {}, setTimeout: (fn, ms) => { const id = ++seq; timers.set(id, { fn, ms }); return id; }, clearTimeout: id => timers.delete(id),
    esc, fmtDay: String, toast() {}, ask: async () => true,
    vps: async (route, options) => { requests.push(JSON.parse(JSON.stringify([route, (options && options.body) || null]))); return {}; } });
  vm.runInContext(page('jobview.js'), context); vm.runInContext(page('flow.js'), context);
  const run = s => vm.runInContext(s, context);
  const ids = s => JSON.parse(vm.runInContext('JSON.stringify(' + s + ')', context));
  run('fwRender = () => {}; fwLoad = async () => {}; loadFlow = async () => {};');
  timers.clear(); // 页面加载时自己挂的定时器不算
  const fire = () => { const all = [...timers.values()]; timers.clear(); for (const t of all) t.fn(); };
  return { run, ids, act: context.ACTS, requests, timers, toasts, fire };
}

test('外部步骤卡：说明、带域名的外链（新窗口、不带来源）、我做完了 / 忽略；外链不是 https 就不放；告知卡只有知道了、不算待办', () => {
  const w = fixture();
  const step = w.run(`needItem({ kind:'step', id:'s1', title:'去智谱控制台充值', why:'余额只剩 3 元', url:'https://open.bigmodel.cn/usercenter?a=1&b="x"' }, true)`);
  assert.match(step, /外部步骤/);
  assert.match(step, /余额只剩 3 元/);
  assert.match(step, /<a class="btn sm" href="https:\/\/open\.bigmodel\.cn\/usercenter\?a=1&amp;b=%22x%22" target="_blank" rel="noopener noreferrer"/);
  assert.match(step, /打开 open\.bigmodel\.cn/);
  assert.match(step, /data-act="nd-done"[^>]*>我做完了/);
  assert.match(step, /data-act="nd-ack"[^>]*>忽略/);
  for (const url of ['javascript:alert(1)', 'http://x.example', 'https://u:p@x.example'])
    assert.doesNotMatch(w.run(`needItem(${JSON.stringify({ kind: 'step', id: 's2', title: 't', url })}, true)`), /<a /, url);
  const notice = w.run(`needItem({ kind:'notice', id:'n1', title:'知会一声', why:'' }, true)`);
  assert.match(notice, /告知/); assert.match(notice, />知道了</); assert.doesNotMatch(notice, /nd-done/);
  assert.equal(w.run(`ndUrgent([{ kind:'notice' }, { kind:'step' }, { kind:'node-away' }, { kind:'failed' }]).length`), 2);
});

test('忽略先压 5 秒：行先藏起来、刷新回来也不显示，到点才发请求', () => {
  const w = fixture();
  w.run(`FW.s = { needs: [{ kind:'step', id:'s1', title:'a', at: 2 }, { kind:'failed', id:'j1', title:'b', at: 1 }] }`);
  w.act['nd-ack']({ dataset: { id: 's1', kind: 'step' } });
  assert.deepEqual(w.requests, [], '还没发');
  assert.deepEqual(w.ids('FW.s.needs.map(n => n.id)'), ['j1']);
  assert.equal(w.toasts.length, 1); assert.match(w.toasts[0].innerHTML, /已忽略这一步[\s\S]*撤回/);
  assert.equal([...w.timers.values()][0].ms, 5000);
  // 这 5 秒里刷新：服务端还开着，先不显示
  assert.deepEqual(w.ids(`ndHeld([{ kind:'step', id:'s1' }, { kind:'failed', id:'j1' }]).map(n => n.id)`), ['j1']);
  w.act['nd-ack']({ dataset: { id: 's1', kind: 'step' } }); // 连点不重复压
  assert.equal(w.timers.size, 1);
  w.fire();
  assert.deepEqual(w.requests[0], ['/flow/steps', { action: 'ack', id: 's1' }]);
  assert.equal(w.toasts[0].removed, true);
  assert.deepEqual(w.ids(`ndHeld([{ kind:'step', id:'s1' }]).map(n => n.id)`), ['s1'], '提交后不再压着');
});

test('撤回：一个请求都不发，那一行放回原处；我做完了 / 失败单的知道了走各自的接口', async () => {
  const w = fixture();
  w.run(`FW.s = { needs: [{ kind:'step', id:'s1', title:'a', at: 2 }, { kind:'failed', id:'j1', title:'b', at: 1 }] }`);
  w.act['nd-done']({ dataset: { id: 's1', kind: 'step' } });
  w.toasts[0].handlers.click();
  assert.equal(w.timers.size, 0);
  assert.deepEqual(w.ids('FW.s.needs.map(n => n.id)'), ['s1', 'j1']);
  w.fire();
  assert.deepEqual(w.requests, []);
  w.act['nd-done']({ dataset: { id: 's1', kind: 'step' } });
  w.act['nd-ack']({ dataset: { id: 'j1', kind: 'failed' } });
  w.fire();
  await new Promise(setImmediate);
  assert.deepEqual(w.requests.sort((a, b) => a[0].localeCompare(b[0])), [['/flow/action', { id: 'j1', action: 'ack' }], ['/flow/steps', { action: 'done', id: 's1' }]]);
});

test('最近忽略：列出来带重开，按类型走各自的接口', async () => {
  const w = fixture();
  const html = w.run(`ndRecent([{ kind:'step', id:'s1', title:'去后台核对', closed:'done', ackAt: Date.now() }, { kind:'failed', id:'j1', title:'挂了', ackAt: Date.now() }], false)`);
  assert.match(html, /<details class="nd-recent">[\s\S]*最近忽略 2/);
  assert.match(html, /做完了 · /);
  assert.equal((html.match(/data-act="nd-reopen"/g) || []).length, 2);
  assert.equal(w.run('ndRecent([], false)'), '');
  for (const [kind, id] of [['step', 's1'], ['notice', 'n1'], ['failed', 'j1'], ['conflict', 'j2'], ['sched', 'c1'], ['patrol', '/p']])
    await w.act['nd-reopen']({ dataset: { id, kind } });
  assert.deepEqual(w.requests, [
    ['/flow/steps', { action: 'reopen', id: 's1' }], ['/flow/steps', { action: 'reopen', id: 'n1' }],
    ['/flow/action', { id: 'j1', action: 'unack' }], ['/flow/action', { id: 'j2', action: 'unack' }],
    ['/flow/schedules', { action: 'unack', id: 'c1' }], ['/flow/patrol', { action: 'unack', id: '/p' }]]);
});

test('浮窗 / 待处理里的「拒绝」和详情里一样先确认，点取消不提交', async () => {
  const w = fixture();
  w.run('var S = { page: "overview" }, __asked = [], __answer = null; ask = async (title) => { __asked.push(title); return __answer; };');
  await w.act['nd-reject']({ dataset: { id: 'j1' } });
  assert.deepEqual(w.requests, []);
  w.run('__answer = {}');
  await w.act['nd-reject']({ dataset: { id: 'j1' } });
  assert.deepEqual(w.requests, [['/flow/action', { id: 'j1', action: 'reject' }]]);
  assert.deepEqual(w.ids('__asked'), ['拒绝这次改动？', '拒绝这次改动？']);
});
