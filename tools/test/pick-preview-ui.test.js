'use strict';
// 派单框底下的模型预览（#90）：自动时问服务端预览，指定时直接写，执行机派单不显示
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = name => fs.readFileSync(require.resolve('../../local/public/' + name), 'utf8');

function page(reply) {
  const nodes = new Map(), timers = [], calls = [];
  const $ = key => {
    if (!nodes.has(key)) nodes.set(key, { value: '', textContent: '', innerHTML: '', hidden: true, title: '', addEventListener() {}, classList: { toggle() {}, add() {}, remove() {}, contains: () => false } });
    return nodes.get(key);
  };
  const vps = async (p, o) => { calls.push([p, o && o.body]); if (reply instanceof Error) throw reply; return reply; };
  const ctx = vm.createContext({ $, $$: () => [], document: { addEventListener() {} }, Element: class {}, ACTS: {}, esc: String, vps,
    setTimeout(fn) { timers.push(fn); return timers.length; }, clearTimeout() {}, setInterval() {}, store: { get: (_k, d) => d, set() {} } });
  vm.runInContext(source('jobview.js'), ctx);
  vm.runInContext(source('flow.js'), ctx);
  return { ctx, $, timers, calls, run: code => vm.runInContext(code, ctx) };
}

test('派单预览：自动时问服务端并显示模型档位和估算，指定时不问，执行机不显示', async () => {
  const p = page({ auto: true, model: 'deepseek/deepseek-flash', level: 'heavy', why: '重档', estimate: { n: 4, cost: [0.2, 0.6], mins: [5, 10] } });
  p.run("FL.mode = 'write'; FL.mdl = [{ id: 'deepseek/deepseek-flash', name: 'DeepSeek Flash' }]");
  Object.assign(p.$('#fl-exec'), { value: 'opencode' }); p.$('#fl-cwd').value = ' ~/repo '; p.$('#fl-prompt').value = '加一行汇总';
  p.run('flPickPreview()');
  assert.equal(p.calls.length, 0, '先等停手再问');
  await p.timers.at(-1)();
  assert.deepEqual(JSON.parse(JSON.stringify(p.calls[0])), ['/flow/pick-preview', { executor: 'opencode', effort: '', cwd: '~/repo', prompt: '加一行汇总', mode: 'write' }]);
  const box = p.$('#fl-pickpv');
  assert.equal(box.hidden, false);
  assert.equal(box.textContent, '自动：DeepSeek Flash · 重档 · 一般 $0.20–0.60 · 5–10 分钟 · 按近 30 天 4 张同类单');
  assert.equal(box.title, '重档');
  // 勾了「长任务」才带 long（12-11）
  p.$('#fl-long').checked = true; p.run('flPickPreview()'); await p.timers.at(-1)();
  assert.equal(JSON.parse(JSON.stringify(p.calls.at(-1)))[1].long, true);
  p.$('#fl-long').checked = false;

  // 在途时表单又改了：旧结果作废
  p.$('#fl-prompt').value = '改成两行'; p.run('flPickPreview()');
  const late = p.timers.length; p.$('#fl-prompt').value = '改成三行'; p.run('flPickPreview()');
  await p.timers[late - 1]();
  assert.equal(box.textContent, '自动：DeepSeek Flash · 重档 · 一般 $0.20–0.60 · 5–10 分钟 · 按近 30 天 4 张同类单');
  assert.equal(box.title, '', '旧请求回来也不写，title 已清');
  await p.timers.at(-1)();
  assert.equal(box.title, '重档');

  // 任务还没写：不估
  p.$('#fl-prompt').value = '  '; p.run('flPickPreview()');
  assert.equal(box.hidden, true);
  p.$('#fl-prompt').value = '加一行汇总';

  const asked = p.calls.length;
  p.$('#fl-model').value = 'deepseek/deepseek-flash';
  p.run('flPickPreview()');
  assert.equal(box.textContent, '指定：DeepSeek Flash');
  assert.equal(p.calls.length, asked, '指定模型不问服务端');

  p.$('#fl-model').value = '';
  p.run("FL.nodes = [{ name: 'pc', executors: [], projects: [] }]"); p.$('#fl-target').value = 'pc/demo';
  p.run('flPickPreview()');
  assert.equal(box.hidden, true, '执行机派单不显示');

  const bad = page(new Error('断了'));
  Object.assign(bad.$('#fl-exec'), { value: 'codex' }); bad.$('#fl-prompt').value = 'x';
  bad.run('flPickPreview()'); await bad.timers.at(-1)();
  assert.equal(bad.$('#fl-pickpv').hidden, false, '问不到要说原因');
  assert.equal(bad.$('#fl-pickpv').textContent, '预览不了：断了');
});
