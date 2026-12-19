'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { fixture, source, deferred } = require('../../remote/test/helpers/loop-window.js');
const { loopIndex } = require('../../local/loop-html.js');
const { LIMIT } = require('../../remote/flow-memory.js');

const repo = 'node:worker/demo', second = '/home/user/project';
const html = source('index.html');
const entry = (id, status, form = 'lesson') => ({ id, repo, title: '处理 <img>', form, text: '核对 <x>', t: 1, keywords: ['处理'], status });
const rule = entry('d', 'pending', 'redline');
const sample = {
  repo, repos: [{ repo, name: 'demo', label: '演示 <img>', product: '网站', pending: 1 },
    { repo: second, name: 'project', product: '网站', pending: 2 }, { repo: '/demo', name: 'demo', product: '', pending: 0 }],
  allowDir: true, limit: LIMIT, drafts: [{ ...rule, imported: true, external: true, verify: 'npm run check' }],
  rules: [entry('r', 'active'), entry('z', 'retired')], verify: ['node --test'], locks: ['test/<input>.test.js'],
  lessons: [{ id: 'l', title: '忘掉我', text: '近期 <svg>', fp: 'abc', src: 'import', t: 2 },
    { id: 'r', title: '保留', text: '常驻 <svg>', fp: 'xyz', pinned: true, t: 3 }],
  redlines: { remind: ['检查 <div>'], checks: { noNewDeps: true }, rules: [{ id: 'red', title: '保护 <a>', paths: ['lib/**'], keywords: ['目标'], verify: ['make check'] }] },
};
const cause = { id: 'day', repo, category: 'logic', t: 1, source: 'verify', symptom: '日期跨月', fix: '先取整 <script>', files: ['lib/day.js'] };
const file = { v: 1, kind: 'loop.memory', repo: 'demo', exportedAt: 1, rules: [], verify: ['new check <b>'], lessons: [], locks: [], rootcause: [] };

function page(respond) {
  const calls = [], questions = [], clicked = [];
  const h = fixture({ ACTS: {}, Element: class {}, fmtDay: String, fmtTime: String, TextDecoder, Blob, fwLoad() {},
    Option: class { constructor(label, value) { this.value = value; } },
    FormData: class { constructor(form) { return Object.entries(form.elements).map(([k, x]) => [k, x.value]); } },
    ask: async (title, opts) => { questions.push({ title, ...opts }); return {}; },
    vps: async (url, opts = {}) => {
      calls.push([url, opts.body]);
      if (url === '/flow/status') return { verify: {}, executors: [], jobs: [] };
      if (url === '/flow/nodes') return { list: [{ name: 'worker', executors: [{ id: 'codex' }] }] };
      const custom = respond?.(url, opts.body);
      if (custom !== undefined) return custom;
      if (url.startsWith('/flow/rootcause?')) return { list: [cause] };
      if (url.startsWith('/flow/memory?')) return { ...sample, repo: new URLSearchParams(url.split('?')[1]).get('repo') || repo };
      if (url === '/flow/memory' && opts.body.action === 'memory-export') return { masked: 7, file };
      return {};
    } });
  const get = k => h.elements.get(k);
  for (const [, id] of html.matchAll(/\bid="((?:mem-|rl-|fl-)[\w-]*|ag-rules-n|page-flow|main)"/g)) h.add(id);
  h.ctx.document.hasFocus = () => true;
  h.ctx.document.body.appendChild = () => {};
  h.ctx.document.createElement = tag => h.add(tag, { click() { clicked.push({ url: this.href, download: this.download }); } });
  const elements = { q: { value: '' }, category: { value: '', add() {} }, only: { value: '1' }, repo: { value: '' } };
  const button = {};
  Object.assign(get('rl-causes'), { elements, reset() { elements.category.value = elements.q.value = ''; }, querySelector: () => button });
  let boxes = [], markup = '';
  Object.defineProperties(get('mem-rows'), {
    innerHTML: { get: () => markup, set(v) {
      markup = v;
      boxes = [...v.matchAll(/<input type="checkbox" value="(\d+)"([^>]*)>/g)].map(([, value, attrs]) =>
        ({ value, checked: attrs.includes('checked'), disabled: attrs.includes('disabled'), closest: sel => sel === '#mem-rows' }));
    } },
    textContent: { set() { this.innerHTML = ''; } },
  });
  get('mem-rows').querySelectorAll = () => boxes.filter(x => x.checked && !x.disabled);
  for (const name of ['jobview.js', 'flow.js', 'rules.js', 'memory.js']) h.run(source(name), name);
  h.run('loadFlow = async () => {}; fwLoad = () => {};');
  const change = async (elem, value) => {
    const target = typeof elem === 'string' ? get(elem) : elem;
    if (value !== undefined) target.value = value;
    await h.events.change.at(-1)({ target });
  };
  async function choose(json, extras) {
    const bytes = Buffer.from(typeof json === 'string' ? json : JSON.stringify(json));
    get('mem-file').files = [{ name: '<img>.json', arrayBuffer: () => bytes, size: bytes.length, ...extras }];
    await change('mem-file');
  }
  return { ...h, calls, questions, clicked, get, change, choose, boxes: () => boxes, act: h.ctx.ACTS, memory: h.ctx.flowMemory };
}

test('两版使用同一个入口和脚本，按产品分组，规矩卡片和根因搜索继续可用，所有导入文本转义', async () => {
  for (const s of [html, loopIndex(html, { title: '回环' })]) {
    assert.match(s, /data-agv="rules"[^\n]*工程记忆/);
    assert.equal(s.split('src="memory.js"').length, 2);
    for (const id of ['rl-body', 'mem-lessons', 'mem-verify', 'mem-redlines', 'rl-causes']) assert.ok(s.includes('id="' + id + '"'));
  }
  assert.match(source('loop/loop-shell.js'), /id: 'rules', name: '工程记忆'/);
  const h = page();
  await h.ctx.rulesPage();
  assert.equal(h.get('mem-content').hidden, false);
  assert.match(h.get('mem-repo').innerHTML, /<optgroup label="网站">(?:<option [^>]+>[^<]+<\/option>){2}<\/optgroup>/);
  assert.equal(h.get('ag-rules-n').textContent, 3);
  const cards = h.get('rl-body').innerHTML;
  assert.match(cards, /导入的草稿/); assert.match(cards, /data-rl-exe="d"/);
  assert.match(cards, /在用的规则/); assert.match(cards, /已停用/);
  assert.match(h.get('mem-lessons').innerHTML, /常驻[\s\S]*近期[\s\S]*导入[\s\S]*忘掉/);
  assert.match(h.get('mem-verify').innerHTML, /node --test[\s\S]*test\/&lt;input&gt;/);
  assert.match(h.get('mem-redlines').innerHTML, /不加依赖[\s\S]*保护[\s\S]*make check/);
  assert.match(h.get('rl-cause-results').innerHTML, /日期跨月[\s\S]*先取整/);
  for (const k of ['mem-repo', 'mem-lessons', 'mem-verify', 'mem-redlines', 'rl-cause-results', 'rl-body'])
    assert.doesNotMatch(h.get(k).innerHTML, /<(img|x|svg|script)>|<input>/);
  const queries = () => h.calls.filter(([s]) => s.startsWith('/flow/rootcause?')).map(([s]) => Object.fromEntries(new URLSearchParams(s.split('?')[1])));
  assert.deepEqual(queries()[0], { q: '', repo, category: '', only: '1' });
  const form = h.get('rl-causes');
  form.elements.q.value = 'day.js & test'; form.elements.category.value = 'test';
  await form.onsubmit({ preventDefault() {} });
  assert.equal(queries().at(-1).q, 'day.js & test');
  await h.change('mem-repo', second);
  assert.deepEqual(queries().at(-1), { q: '', repo: second, category: '', only: '1' });
  await h.act['mem-forget']({ dataset: { id: 'l', fp: 'abc' } });
  await h.act['rl-do']({ dataset: { id: 'd', a: 'approve' } });
  assert.deepEqual(structuredClone(h.calls.filter(([, b]) => b)), [
    ['/flow/lessons', { action: 'lesson-forget', id: 'l', fp: 'abc' }],
    ['/flow/rules', { action: 'rule-approve', id: 'd' }],
  ]);
});

test('根因和仓库请求乱序返回时只显示当前仓库，手机不请求记忆和锁', async () => {
  const old = deferred(), delayed = deferred();
  let slow = true;
  const h = page(url => {
    if (url.startsWith('/flow/rootcause?')) return url.includes('worker') ? old.promise : { list: [] };
    if (url.startsWith('/flow/memory?') && slow) return delayed.promise;
  });
  const first = h.memory.page('/nonexistent');
  slow = false;
  const secondRequest = h.memory.page(repo);
  await new Promise(resolve => setImmediate(resolve));
  await h.memory.page(second);
  delayed.resolve({ ...sample, repo: '/nonexistent' });
  old.resolve({ list: [cause] });
  await Promise.all([first, secondRequest]);
  assert.equal(h.get('mem-repo').value, second);
  assert.match(h.get('rl-cause-results').innerHTML, /没有找到/);
  const phone = page();
  phone.ctx.LoopPhone = { can: () => false };
  await phone.ctx.rulesPage();
  await phone.memory.showLocks(phone.get('fl-locks'), { cwd: second });
  assert.equal(phone.get('fl-locks').hidden, true); assert.deepEqual(phone.calls, []);
});

test('先提示打码数，拒绝时不创建下载，确认时只保存白名单文件', async () => {
  const h = page();
  await h.memory.page();
  const blobs = [];
  h.ctx.URL = { createObjectURL(b) { blobs.push(b); return 'blob:memory'; }, revokeObjectURL() {} };
  const yes = h.ctx.ask; h.ctx.ask = async () => null;
  await h.act['mem-export']();
  assert.equal(blobs.length, 0); assert.equal(h.clicked.length, 0);
  h.ctx.ask = yes;
  await h.act['mem-export']();
  assert.match(h.questions[0].html, /打码了 7 处/);
  assert.deepEqual(h.clicked, [{ url: 'blob:memory', download: 'loop-memory-demo.json' }]);
  assert.deepEqual(JSON.parse(await blobs[0].text()), file);
  assert.equal(h.calls.at(-1)[1].action, 'memory-export'); assert.equal(h.calls.at(-1)[1].id, repo);
});

test('选文件、另选落点、三栏默认只勾新增。取消确认不写，确认只送令牌与逐项序号', async () => {
  const h = page((url, b) => {
    if (b?.action === 'memory-preview') return { repo: b.id, from: file.repo, token: 'once', masked: 0, rows: [
      { kind: 'rules', state: 'new', item: rule, index: 0 }, { kind: 'lessons', state: 'same', item: sample.lessons[0], index: 1 },
      { kind: 'verify', state: 'conflict', item: 'new check <b>', current: 'old check', index: 2 },
      { kind: 'rootcause', state: 'new', item: cause, index: 3 }, { kind: 'locks', state: 'new', item: 'test/<x>.js', index: 4 },
      { kind: 'rules', state: 'conflict', inFile: true, current: rule, item: { ...rule, text: '第二条' }, index: 5 },
    ] };
    if (b?.action === 'memory-import') return { written: b.values.selected.length };
  });
  await h.memory.page();
  await h.choose(file);
  assert.equal(h.get('mem-target').value, ''); assert.equal(h.get('mem-preview').disabled, true);
  await h.change('mem-target', second);
  assert.equal(h.get('mem-preview').disabled, false);
  await h.act['mem-preview']();
  const rows = h.get('mem-rows').innerHTML;
  assert.match(rows, /新增[\s\S]*已有相同[\s\S]*冲突[\s\S]*new check &lt;b&gt;[\s\S]*old check/);
  assert.doesNotMatch(rows, /<img>|<x>|<script>/);
  assert.match(rows, /本地已有[\s\S]*第二条[\s\S]*文件中的另一项/);
  const checked = () => h.boxes().filter(x => x.checked).map(x => x.value);
  const box = i => h.boxes().find(x => x.value === String(i));
  assert.deepEqual(checked(), ['0', '3', '4']); assert.equal(box(1).disabled, true); assert.equal(box(2).disabled, false);
  box(0).checked = box(3).checked = box(4).checked = false;
  await h.change(box(0));
  assert.equal(h.get('mem-apply').disabled, true);
  box(2).checked = true;
  await h.change(box(2));
  const yes = h.ctx.ask;
  h.ctx.ask = async () => null;
  await h.act['mem-apply']();
  assert.equal(h.calls.filter(([, b]) => b).length, 1);
  h.ctx.ask = yes;
  await h.act['mem-apply']();
  assert.match(h.questions[0].html, /执行以下命令[\s\S]*new check &lt;b&gt;/);
  assert.deepEqual(structuredClone(h.calls.filter(([, b]) => b)), [
    ['/flow/memory', { action: 'memory-preview', id: second, values: { file } }],
    ['/flow/memory', { action: 'memory-import', id: second, values: { token: 'once', selected: [2] } }],
  ]);
  assert.equal(h.get('mem-repo').value, second); assert.equal(h.get('mem-import').hidden, true);
});

test('大文件在读内容前即拒绝，坏 JSON 与版本提示原因，切换目标或关掉后不接受过时预览', async () => {
  const old = deferred();
  const h = page((url, b) => b?.action === 'memory-preview' ? old.promise : undefined);
  await h.memory.page();
  let opened = false;
  await h.choose('', { size: LIMIT + 1, arrayBuffer: () => { opened = true; } });
  assert.equal(opened, false); assert.match(h.notices.at(-1)[0], /过大/);
  await h.choose('not json'); assert.match(h.notices.at(-1)[0], /JSON/);
  await h.choose({ ...file, v: 2 }); assert.match(h.notices.at(-1)[0], /版本/);
  await h.choose({ ...file, kind: 'wrong' }); assert.match(h.notices.at(-1)[0], /loop.memory/);
  await h.choose({ ...file, locks: null }); assert.match(h.notices.at(-1)[0], /格式/);
  await h.choose({ ...file, ledger: 'private' }); assert.match(h.notices.at(-1)[0], /格式/);
  assert.equal(h.get('mem-import').hidden, true);
  assert.equal(h.calls.filter(([, b]) => b).length, 0);
  await h.choose(file); await h.change('mem-target', repo);
  const pending = h.act['mem-preview']();
  await h.change('mem-target', second);
  old.resolve({ token: 'old', rows: [], from: 'demo', repo, masked: 0 });
  await pending;
  assert.equal(h.get('mem-plan').hidden, true);
  h.act['mem-close']();
  await h.act['mem-apply']();
  assert.equal(h.calls.filter(([, b]) => b).length, 1);
});

function lockControl(el) {
  let markup = '', input;
  Object.defineProperties(el, {
    innerHTML: { get: () => markup, set(v) { markup = v; input = v ? { checked: / checked/.test(v) } : null; } },
    textContent: { set() { this.innerHTML = ''; } },
  });
  el.querySelector = () => input;
  return el;
}
const last = { repo, locks: ['test/<img>.js', 'test/extra.js'], verify: 'npm test' };

test('经典派单一键带锁，默认、模板和下一单都不带，等待确认期间换了勾选不发送', async () => {
  const h = page((url, body) => url.startsWith('/flow/memory?locks=1') ? last : url === '/flow/jobs' ? { id: 'sent' } : undefined);
  const box = lockControl(h.get('fl-locks'));
  h.run("FL.mode='write'; FL.nodes=[{name:'worker'}]; FL.st = { verify: {} };");
  h.get('fl-exec').value = 'codex'; h.get('fl-target').value = 'worker/demo';
  await h.memory.showLocks(box, { node: 'worker', project: 'demo' });
  assert.match(box.innerHTML, /带上上次锁过的测试/); assert.doesNotMatch(box.innerHTML, /<img>/);
  assert.equal(box.querySelector().checked, false);
  assert.equal(h.get('fl-verify').value, 'npm test');
  const send = () => { h.get('fl-prompt').value = '调整测试'; return h.act['fl-send'](); };
  const sent = () => h.calls.filter(([url]) => url === '/flow/jobs').map(([, body]) => body);
  await send(); assert.equal(sent()[0].lock, undefined);
  box.querySelector().checked = true;
  h.get('fl-prompt').value = '用模板';
  assert.equal(h.ctx.flFormBody().lock, undefined);
  await send();
  assert.deepEqual(sent()[1].lock, last.locks); assert.equal(sent()[1].lockRepo, repo);
  assert.equal(box.querySelector().checked, false);
  await send(); assert.equal(sent()[2].lock, undefined);
  h.get('fl-verify').value = '';
  h.ctx.flAskVerify = async () => { box.querySelector().checked = true; return 'npm test'; };
  await send(); assert.equal(sent().length, 3);
  box.querySelector().checked = false;
  h.ctx.flAskVerify = async () => { h.get('fl-verify').value = '新命令'; return '旧命令'; };
  await send(); assert.equal(sent().length, 3);
  assert.equal(h.get('fl-verify').value, '新命令');
  h.get('fl-tag').value = 'pool'; h.ctx.flLocks();
  assert.equal(box.hidden, true);
});

test('回环新任务直接派到选中的项目，写单可选锁，只读和换仓库立即清空，迟到结果不回填', async () => {
  const late = deferred();
  const h = page(url => {
    if (url.startsWith('/flow/memory?locks=1')) return url.includes('older') ? late.promise : last;
    if (url === '/flow/jobs') return {}; // 留在派单页检查请求
  });
  h.add('main');
  const { T, FL, sendNew, paintPicks, composer } = h.load('task', 'T, FL, sendNew, paintPicks, composer');
  assert.match(composer('new'), /id="lp-locks"/);
  assert.doesNotMatch(composer('task'), /id="lp-locks"/);
  const box = lockControl(h.add('lp-locks'));
  const old = h.memory.showLocks(box, { node: 'worker', project: 'older' });
  const input = h.add('lp-input', { value: '检查功能', dataset: { dk: 'new' } });
  for (const id of ['lp-col', 'lp-hint', 'lp-fine']) h.add(id);
  for (const id of ['lp-pk-model', 'lp-pk-proj', 'lp-pk-perm']) h.add(id, { querySelector: () => h.add(id + '-label') });
  const mode = h.add('lp-c-mode', { value: 'write' });
  h.add('lp-c-acc', { hidden: true });
  for (const [id, value] of [['lp-c-exec', 'codex'], ['fl-exec', 'codex'], ['lp-c-proj', 't:worker/demo'], ['fl-target', 'worker/demo']]) {
    const o = { value, textContent: value };
    h.add(id, { value, options: [o], selectedOptions: [o] });
  }
  Object.assign(FL, { st: { jobs: [], verify: {}, localExec: false }, mdlFor: 'codex', modelNode: 'worker',
    nodes: [{ name: 'worker', projects: [{ id: 'demo', path: '/repo' }], executors: [{ id: 'codex' }] }] });
  Object.assign(T, { mode: 'new', restored: true, form: { project: 't:worker/demo', projectPath: '/repo' } });
  paintPicks();
  late.resolve({ repo: 'node:worker/older', locks: ['older'] });
  await old;
  await new Promise(resolve => setImmediate(resolve));
  assert.doesNotMatch(box.innerHTML, /older/);
  assert.match(box.innerHTML, /extra\.js/);
  assert.equal(box.querySelector().checked, false);
  box.querySelector().checked = true;
  await sendNew();
  const body = h.calls.find(([url]) => url === '/flow/jobs')?.[1];
  assert.ok(body, JSON.stringify(h.notices)); assert.equal(body.prompt, input.value);
  assert.equal(body.lockRepo, repo); assert.deepEqual(body.lock, last.locks); assert.equal(body.needs_approval, true);
  mode.value = 'read'; paintPicks();
  assert.equal(box.hidden, true); assert.equal(box.querySelector(), null);
  mode.value = 'write'; paintPicks();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(box.querySelector().checked, false);
});

test('回环 /memory 直接打开当前项目，折叠组里没有按钮时也能用', async () => {
  const h = page();
  let cleared = 0, opening;
  h.ctx.LPT = { mode: 'new', ctx: () => ({ node: 'worker', project: 'demo' }) };
  h.ctx.lpOpenMemory = () => { opening = h.ctx.rulesPage(); };
  const { run } = h.load('composer', 'run');
  await run({ id: 'memory', enabled: true }, '', { same: () => true }, () => { cleared++; });
  await opening;
  assert.equal(cleared, 1);
  assert.ok(h.calls.some(([url]) => url === '/flow/memory?node=worker&project=demo'));
  assert.ok(!h.calls.some(([url]) => url === '/flow/act'));
});

test('导入后派单框同步已保存的命令，保留手填值，原来的勾选不自动带上新测试', async () => {
  for (const manual of ['', '临时检查']) {
    let saved = last;
    const h = page((url, b) => {
      if (url.startsWith('/flow/memory?locks=1')) return saved;
      if (b?.action === 'memory-preview') return { repo, from: 'old', token: 'once', masked: 0, rows: [
        { kind: 'verify', state: 'conflict', item: file.verify[0], current: last.verify, index: 0 },
        { kind: 'locks', state: 'new', item: 'test/new.js', index: 1 },
      ] };
      if (b?.action === 'memory-import') {
        saved = { repo, verify: file.verify[0], locks: [...last.locks, 'test/new.js'] };
        return { written: 2 };
      }
    });
    const box = lockControl(h.get('fl-locks')), field = h.get('fl-verify');
    await h.memory.page();
    await h.memory.showLocks(box, { node: 'worker', project: 'demo' });
    box.querySelector().checked = true;
    assert.equal(field.value, last.verify);
    if (manual) field.value = manual;
    await h.choose(file);
    await h.change('mem-target', repo);
    await h.act['mem-preview']();
    h.boxes().find(x => x.value === '0').checked = true;
    await h.act['mem-apply']();
    assert.equal(field.value, manual || file.verify[0]);
    assert.match(box.innerHTML, /test\/new\.js/);
    assert.equal(box.querySelector().checked, false);
  }
});

test('/memory 原会话目录已移除时可另选仓库，选择前不会展示或导出默认仓库的记忆', async () => {
  const h = page(url => {
    if (url.includes('removed')) return Promise.reject(Object.assign(Error('请先选择已登记的项目'), { status: 400 }));
    if (url === '/flow/memory') return sample;
  });
  let opening;
  h.ctx.lpOpenMemory = () => { opening = h.ctx.rulesPage(); };
  h.memory.open({ cwd: '/removed' });
  await opening;
  assert.match(h.get('mem-status').textContent, /重新选择/);
  assert.equal(h.get('mem-repo').disabled, false);
  assert.equal(h.get('mem-repo').value, '');
  assert.ok(h.get('mem-export').disabled && h.get('mem-content').hidden);
  await h.act['mem-export']();
  assert.ok(!h.calls.some(([, b]) => b));
  await h.change('mem-repo', repo);
  assert.equal(h.get('mem-export').disabled, false);
});

test('回环 Code 的 /memory 用会话目录，保留同名 CLI 命令，手机不加窗口动作', async () => {
  const h = page();
  h.ctx.S.features.codeMode = true;
  h.ctx.LPT = { mode: 'code', page() {}, showPage() {}, ctx: () => h.ctx.lpCode.ctx() };
  const { CM, cmds } = h.load('code', 'CM, cmds');
  CM.exec = 'claude';
  CM.sess = { id: 'csMemory', cwd: second, init: { at: 1, commands: [{ name: 'memory' }] } };
  CM.cmdL = { key: 'id:csMemory:1', v: {} };
  const menu = cmds(), action = menu.acts.find(a => a.id === 'memory');
  assert.equal(menu.cli[0].slash, 'claude:memory');
  assert.equal(menu.cli[0].send, '/memory');
  let opening;
  h.ctx.lpOpenMemory = () => { opening = h.ctx.rulesPage(); };
  const { run } = h.load('composer', 'run');
  await run(action, '', { same: () => true }, () => {});
  await opening;
  assert.equal(h.get('mem-repo').value, second);
  h.ctx.document.documentElement.dataset.phone = '1';
  const phone = cmds();
  assert.ok(!phone.acts.some(a => a.id === 'memory'));
  assert.equal(phone.cli[0].slash, 'memory');
});

test('多环线路只给表单对应的第一步带上测试，保存的步骤和下一次派单不继承', async () => {
  const h = page(url => url.startsWith('/flow/memory?locks=1') ? { ...last, repo: second } :
    url === '/flow/runs' ? { name: '流水线' } : undefined);
  h.run(source('route.js'), 'route.js');
  h.run("rtLoadRuns = async () => {}; FL.mode='write'; FL.st={verify:{},executors:[{id:'codex',name:'Codex'}]}; RT.steps = [{type:'job',job:{executor:'codex',mode:'write',verify:'node other.js'}}];");
  h.get('fl-exec').value = 'codex';
  h.get('fl-cwd').value = second;
  h.get('fl-prompt').value = '修改检查';
  const box = lockControl(h.get('fl-locks'));
  await h.memory.showLocks(box, { cwd: second });
  box.querySelector().checked = true;
  await h.act['fl-send']({});
  assert.equal(box.querySelector().checked, false, JSON.stringify(h.notices));
  await h.act['fl-send']({});
  const [first, next] = h.calls.filter(([url]) => url === '/flow/runs').map(([, b]) => b);
  assert.deepEqual(first.steps[0].job.lock, last.locks);
  assert.equal(first.steps[0].job.lockRepo, second);
  assert.equal(first.steps[1].job.lock, undefined);
  assert.equal(next.steps[0].job.lock, undefined);
  assert.ok(h.run("rtAll().every(s => !s.job.lock)"));
});
