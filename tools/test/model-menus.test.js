'use strict';
// 同一家在 Code 页和派单页的模型菜单要一致（12-15）：
//   - Claude 的命令行不报模型清单：派单也列 FC_MODELS（和主控对话、Code 页同一份），不给思考强度（工作流跑 Claude 不传 --effort）；
//   - 模型清单读到空的（节点刚连上、反重力的模型还没探完）只记 30 秒，Code 页（strict）按没读到处理，下次打开菜单再读。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const page = name => fs.readFileSync(require.resolve('../../local/public/' + name), 'utf8');
const plain = x => JSON.parse(JSON.stringify(x));

function modelListFixture(answers) {
  const src = page('app.js'), calls = [];
  const start = src.indexOf('const MODELS = {};');
  const end = src.indexOf('// 下拉框里模型说明', start);
  assert.ok(start >= 0 && end > start, 'app.js 里找不到 modelList 那一段');
  const context = vm.createContext({
    window: { addEventListener() {} },
    vps: async route => { calls.push(route); const a = answers.shift(); if (a instanceof Error) throw a; return a; },
  });
  vm.runInContext(src.slice(start, end), context);
  return { run: s => vm.runInContext(s, context), calls };
}

test('模型清单：空的不记 10 分钟；Code 页读到空的报没读到，过一会儿重读就能拿到', async () => {
  const L = [{ id: 'gemini-4-neon', name: 'gemini-4-neon', efforts: ['low'] }];
  const w = modelListFixture([{ list: [] }, { list: L }, { list: [] }]);
  await assert.rejects(w.run("modelList('agy', { strict: true })"), /没读到模型列表/);
  // 30 秒内再问：不重复请求，strict 照样报没读到；不 strict 给空
  await assert.rejects(w.run("modelList('agy', { strict: true })"), /没读到模型列表/);
  assert.deepEqual(plain(await w.run("modelList('agy')")), []);
  assert.equal(w.calls.length, 1);
  w.run("MODELS.agy.at -= 31e3"); // 过了 30 秒
  assert.deepEqual(plain(await w.run("modelList('agy', { strict: true })")), L);
  assert.equal(w.calls.length, 2);
  // 有内容的照旧记 10 分钟
  w.run("MODELS.agy.at -= 5 * 60e3");
  assert.deepEqual(plain(await w.run("modelList('agy', { strict: true })")), L);
  assert.equal(w.calls.length, 2);
});

test('模型清单：读失败时 strict 报错、不 strict 退回上次的', async () => {
  const L = [{ id: 'gpt-6.3-astra', name: 'x', efforts: [] }];
  const w = modelListFixture([{ list: L }, new Error('断了'), new Error('断了')]);
  await w.run("modelList('codex')");
  w.run("MODELS.codex.at -= 11 * 60e3");
  assert.deepEqual(plain(await w.run("modelList('codex')")), L);
  await assert.rejects(w.run("modelList('codex', { strict: true })"), /断了/);
});

function flowFixture() {
  const elements = new Map();
  const $ = id => {
    if (!elements.has(id)) elements.set(id, { value: '', innerHTML: '', textContent: '', options: [], dataset: {}, closest: () => ({}), addEventListener() {} });
    return elements.get(id);
  };
  const context = vm.createContext({ $, ACTS: {}, Element: class {}, document: { addEventListener() {} }, store: { get: (_, def) => def, set() {} },
    setInterval() {}, setTimeout() {}, clearTimeout() {}, esc: String, fmtDay: String, EFFORT_NAME: { low: '低', medium: '中', high: '高' },
    mdesc: d => d, modelList: async () => [], vps: async () => ({}) });
  vm.runInContext(page('jobview.js'), context); vm.runInContext(page('flow.js'), context);
  const run = s => vm.runInContext(s, context);
  run("loadFlow = async () => {}; flPickPreview = () => {};");
  return { $, run };
}

test('派单页：Claude 也列 FC_MODELS 里的模型（不带思考强度），别家照节点报的', async () => {
  const w = flowFixture();
  const fc = plain(w.run('FC_MODELS')).filter(([id]) => id).map(([id]) => id);
  const claude = plain(w.run("flFallbackModels('claude', [])"));
  assert.deepEqual(claude.map(m => m.id), fc);
  assert.ok(claude.every(m => Array.isArray(m.efforts) && !m.efforts.length));
  assert.equal(claude.find(m => m.id === 'claude-haiku-5-5').name, 'Haiku 5.5');
  const codex = [{ id: 'gpt-6.3-astra', name: 'gpt-6.3-astra', efforts: ['low'] }];
  assert.deepEqual(plain(w.run(`flFallbackModels('codex', ${JSON.stringify(codex)})`)), codex);
  assert.deepEqual(plain(w.run("flFallbackModels('agy', [])")), []);

  // 回环本机节点不报 Claude 的模型：派单表单里照样能选
  w.run("FL.nodes = [{ name: 'local-pc', online: true, projects: [{ id: 'demo' }], executors: [{ id: 'claude' }, { id: 'codex', models: ['gpt-6.3-astra'], modelCaps: {} }] }]");
  w.$('#fl-target').value = 'local-pc/demo';
  await w.run("flModels('claude')");
  assert.deepEqual(plain(w.run('FL.mdl')).map(m => m.id), fc);
  assert.match(w.$('#fl-model').innerHTML, /value="claude-opus-5-5"/);
  await w.run("flModels('codex')");
  assert.deepEqual(plain(w.run('FL.mdl')).map(m => m.id), ['gpt-6.3-astra']);
});
