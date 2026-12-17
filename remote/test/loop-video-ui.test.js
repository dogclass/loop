'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { fixture, source, deferred } = require('./helpers/loop-window.js');
const { loopIndex } = require('../../local/loop-html.js');
const { enabled, excluded, routeFeature } = require('../features.js');
const { RECIPES } = require('../../local/media-recipes.js');
const { WORDS } = require('../flow-chain.js');
const { checkRecipe } = require('../node-proto.js');

const movie = { id: 'movie', path: 'D:\\片子', label: '片子' };
const recent = '原片/第3集.mp4';
const videos = ['第1集.mov', recent, '第10集 & <花絮>.mp4'];
const files = { videos, recent, subtitles: ['别的.srt', '原片/第3集.ass'] };
const html = loopIndex('<html lang="zh-CN"><link rel="stylesheet" href="style.css"><body></body>', { title: '回环' });
const data = html.match(/id="lp-video-templates">(.+?)<\/script>/)[1];
const json = v => JSON.parse(JSON.stringify(v));

test('模板、预览脚本和媒体接口只随回环版提供', () => {
  for (const edition of ['loop', 'personal', 'product']) {
    const flags = enabled(edition);
    assert.equal(Boolean(flags[routeFeature('/api/media/file')]), edition === 'loop');
    for (const file of ['local/project-media.js', 'local/public/loop/loop-templates.js', 'local/public/loop/loop-media.js', 'local/public/loop/loop-shots.js', 'local/public/loop/loop-video.css'])
      assert.equal(excluded(flags).includes(file), edition !== 'loop', file);
  }
});

// 真正的 Code、Flow、派单和弹窗脚本。只模拟窗口元素、项目列表和两端接口。
function page(extra = {}) {
  const posts = [], nav = [], clicks = [];
  const node = { name: 'local-pc', online: true, projects: [movie], executors: [] };
  const h = fixture({ ACTS: {}, Element: class {}, fmtDay: String, AbortController,
    api: async url => { assert.equal(url, '/api/media/files?project=movie'); return files; },
    go: page => nav.push(page), checkUpdate: () => nav.push('check'), lpSetApp: mode => nav.push(mode),
    vps: async (url, options) => {
      assert.equal(url, '/flow/jobs'); assert.equal(options.method, 'POST');
      posts.push(json(options.body)); return { id: 'job1' };
    }, ...extra });
  h.add('lp-video-templates', { textContent: data });
  h.add('main'); h.add('page-flow');
  h.ctx.document.hasFocus = () => true;
  h.ctx.S.features.codeMode = true;
  h.run(source('jobview.js'), 'jobview.js'); h.run(source('flow.js'), 'flow.js');
  h.run('loadFlow = async () => {}');
  const create = h.ctx.document.createElement;
  h.ctx.document.createElement = tag => {
    const el = create(tag);
    if (tag === 'section') el.addEventListener = (key, fn) => { if (key === 'click') clicks.push(fn); };
    return el;
  };
  h.load('templates');
  const media = h.load('media', 'thumbnail, view, code, receipt, detail, mount');
  h.load('shots');
  const flow = h.load('task', 'FL, T, paintNewIntro, colHtml, selectProject');
  flow.FL.st = { jobs: [], executors: [], localExec: false };
  flow.FL.nodes = [node]; flow.T.restored = true;
  h.ctx.LPT.open = id => nav.push(id);
  const code = h.load('code', 'CM, paintPad, streamHtml');
  const elems = new Map();
  const part = sel => {
    if (!elems.has(sel)) elems.set(sel, h.add(sel, { insertAdjacentHTML(_, s) { this.innerHTML += s; } }));
    return elems.get(sel);
  };
  h.ctx.document.createElement = tag => {
    if (tag !== 'dialog') return create(tag);
    return h.add('dialog', { querySelector: part, showModal() {
      this.open = true;
      const opts = this.innerHTML.match(/<select data-folder>(.+?)<\/select>/)?.[1] || '';
      part('[data-folder]').value = opts.match(/value="([^"]+)" selected/)?.[1] || '';
    }, close() { this.open = false; this.onclose?.(); } });
  };
  const d = () => h.elements.get('dialog');
  const open = (id, arg = {}) => h.ctx.LPTemplates.open(id, { dir: movie.path, env: 'local', current: () => true, ...arg });
  const click = (vt, props = {}, pos) => d().onclick({ target: {
    dataset: { vt, ...props }, closest(s) { return s === '[data-vt]' ? this : { dataset: { pos } }; },
    parentElement: { querySelectorAll: () => [] },
  } });
  const choose = (index, checked = true) => d().onchange({ target: { dataset: { index }, checked, matches: () => false } });
  const type = value => {
    const el = part('[data-extra]'); el.matches = () => false; el.value = value; d().oninput({ target: el });
  };
  return { ...h, ...flow, ...code, posts, nav, clicks, node, part, d, open, click, choose, type, media };
}

test('两个入口从同一份模板表生成，按当前项目选最近的视频，不改变原有草稿', async () => {
  assert.match(html, /loop\/loop-video\.css/);
  assert.ok(html.indexOf('loop/loop-templates.js') < html.indexOf('loop/loop-code.js'));
  assert.deepEqual(JSON.parse(data), RECIPES.map(({ id, title, desc, files, options }) => ({ id, title, desc, files, options })));
  for (const where of ['cm', 'lpt']) {
    const h = page();
    const draft = h.add(where === 'cm' ? 'cm-input' : 'lp-input', { value: '别丢草稿' });
    const here = h.add(where === 'cm' ? 'cm-pad' : 'lp-col');
    h.T.mode = where === 'cm' ? 'code' : 'new';
    if (where === 'cm') {
      Object.assign(h.CM, { dir: 'd:/片子/', env: 'local', id: '' }); h.paintPad();
    } else {
      const v = 't:local-pc/movie';
      h.add('lp-c-proj', { value: v }); h.selectProject(v); h.paintNewIntro();
    }
    for (const t of RECIPES) {
      assert.ok(here.innerHTML.includes(`data-${where}="video" data-v="${t.id}"`));
      assert.ok(here.innerHTML.includes('>' + t.title + '</button>'));
    }
    const btn = { dataset: { [where]: 'video', v: 'denoise' } };
    for (const fn of where === 'cm' ? h.events.click : h.clicks)
      await fn({ target: { closest: s => s === '[data-' + where + ']' ? btn : null } });
    assert.ok(h.d()?.open);
    assert.match(h.part('[data-source]').innerHTML, /data-index="1" checked/);
    assert.match(h.part('[data-source]').innerHTML, /第10集 &amp; &lt;花絮&gt;/);
    assert.equal(h.posts.length, 0);
    h.click('option', { key: 'strength', value: 'strong' });
    assert.equal(h.part('[data-vt="send"]').disabled, false);
    await h.click('send'); // 没登录 AI 也要真的发到控制面
    const j = h.posts[0];
    assert.equal(j.title, '降噪：第3集.mp4');
    assert.equal(j.node, 'local-pc'); assert.equal(j.project, 'movie'); assert.equal(j.needs_approval, true);
    assert.deepEqual(j.recipe, { id: 'denoise', files: [recent], opts: { picture: 'no', strength: 'strong' } });
    assert.equal(draft.value, '别丢草稿');
    assert.deepEqual(h.nav, ['flow', 'job1']);
  }
});

test('镜头样式随云端允许的外部样式表加载，页面脚本不创建内联样式', () => {
  const h = fixture();
  h.ctx.document.createElement = () => assert.fail('加载镜头脚本不应添加样式标签');
  h.load('shots');
  assert.match(html, /loop\/loop-video\.css/);
  const css = source('loop/loop-video.css');
  assert.match(css, /\.lp-shots\s*\{[^}]*display:\s*grid/);
  assert.match(css, /\.lp-shots \.lp-shot-actions\s*\{[^}]*flex-wrap:\s*wrap/);
  assert.match(css, /\.lp-shots \.lp-shot-why\s*\{/);
});

test('拼接可多选、移除、拖动和按箭头调序，片名和额外要求不会触发自动接上游', async () => {
  const h = page();
  h.node.executors = [{ id: 'claude' }, { id: 'opencode' }];
  await h.open('concat', { prefer: 'opencode' });
  assert.equal(h.part('[data-vt="send"]').disabled, true);
  h.choose(2); h.choose(0);
  h.click('remove', {}, 1);
  assert.equal(h.part('[data-vt="send"]').disabled, false);
  h.choose(1); h.click('up', {}, 2);
  const drag = i => ({ target: { closest: () => ({ dataset: { pos: i } }) }, dataTransfer: { setData() {} }, preventDefault() {} });
  h.d().ondragstart(drag(1)); h.d().ondrop(drag(0));
  assert.match(h.part('[data-chosen]').innerHTML, /会按你调整后的顺序拼接/);
  h.click('option', { key: 'fade', value: 'yes' });
  h.type('   拼接以后稍微调亮一点   ');
  await h.click('send');
  const j = h.posts[0]; assert.equal(j.executor, 'opencode');
  assert.deepEqual(j.recipe, { id: 'concat', files: [videos[2], videos[0], videos[1]], opts: { fade: 'yes' }, extra: '拼接以后稍微调亮一点' });
  assert.ok(!WORDS.test(j.prompt));
  assert.match(j.prompt, /加淡入淡出/);
  checkRecipe(j.recipe);
});

test('改尺寸按按钮派出，没 AI 账号明确说明并保留额外要求，手动清空后不再带上', async () => {
  const none = page();
  await none.open('resize');
  none.choose(0);
  assert.match(none.part('[data-ai]').textContent, /没登录 AI 账号也能按固定做法处理/);
  assert.equal(none.part('[data-vt="send"]').disabled, false);
  none.type('  帮我把背景变暗  ');
  assert.match(none.part('[data-ai]').textContent, /额外要求需要 AI 账号.*额外要求会保留/);
  assert.match(none.part('[data-ai]').innerHTML, /去登录/);
  assert.equal(none.part('[data-vt="send"]').textContent, '先按固定做法做');
  await none.click('send');
  assert.equal(none.posts[0].executor, '');
  assert.equal(none.posts[0].recipe.extra, undefined);
  assert.equal(none.posts[0].deferredExtra, '帮我把背景变暗');
  const h = page();
  h.node.executors = [{ id: 'codex' }];
  await h.open('resize');
  assert.match(h.d().innerHTML, /竖屏 9:16.*横屏 16:9.*方形 1:1/s);
  assert.doesNotMatch(h.d().innerHTML, /ffmpeg|local-pc|spec|recipe/);
  h.choose(0);
  h.type('把背景变暗');
  assert.doesNotMatch(h.part('[data-ai]').innerHTML, /去加账号/);
  assert.equal(h.part('[data-vt="send"]').disabled, false);
  h.type('  ');
  h.click('option', { key: 'size', value: '1:1' }); h.click('option', { key: 'fill', value: 'crop' });
  await h.click('send');
  assert.deepEqual(h.posts[0].recipe, { id: 'resize', files: [videos[0]], opts: { size: '1:1', fill: 'crop' } });
});

test('最近的视频是同一个模板上次做的成品时默认选最近的原片；别的模板做的成品照常默认选（N2 ⑦ 走查）', async () => {
  const made = '输出/j9/第3集-降噪.mp4', joined = '输出/j10/拼接.mp4';
  for (const [tid, newest, want] of [['denoise', made, recent], ['resize', made, made], ['subtitle', joined, joined], ['concat', joined, recent]]) {
    const h = page({ api: async () => ({ ...files, videos: [...videos, made, joined], recent: newest, recentSource: recent }) });
    h.FL.st.jobs = [{ id: 'j9', title: '降噪：第3集.mp4' }, { id: 'j10', title: '拼接：第1集.mov 等2 段' }];
    await h.open(tid);
    const checked = h.part('[data-source]').innerHTML.match(/data-index="(\d+)" checked/);
    assert.equal(checked && [...videos, made, joined][checked[1]], want, tid);
  }
});

test('字幕缺失时说清楚，补进文件夹后刷新，同名优先，换片不沿用旧字幕', async () => {
  let result = { ...files, subtitles: [] };
  const h = page({ api: async () => result });
  await h.open('subtitle');
  assert.match(h.part('[data-chosen]').innerHTML, /先把字幕文件（\.srt）放进这个文件夹.*AI.*写一份/);
  assert.ok(h.part('[data-vt="send"]').disabled);
  result = files; await h.click('refresh');
  assert.match(h.part('[data-chosen]').innerHTML, /原片\/第3集\.ass" selected/);
  h.choose(0); assert.ok(h.part('[data-vt="send"]').disabled);
  h.d().onchange({ target: { matches: s => s === '[data-subtitle]', value: '别的.srt' } });
  h.click('option', { key: 'place', value: 'top' });
  await h.click('send');
  assert.deepEqual(h.posts[0].recipe, { id: 'subtitle', files: [videos[0]], opts: { fontSize: 'normal', place: 'top' }, subtitle: '别的.srt' });
});

test('多子项目不默认挑第一个，按上次认路的项目预选，迟到的清单不换片，目录被重新登记时阻止误派', async () => {
  const a = { ...movie, parent: 'all', kind: 'video' }, b = { ...a, id: 'two', path: 'D:\\镜头', label: '镜头' };
  const later = deferred(), urls = [];
  const h = page({ api: url => { urls.push(url); return url.endsWith('two') ? later.promise : files; } });
  h.node.projects = [{ id: 'all', path: 'D:\\集合', label: '集合' }, a, b];
  await h.open('denoise', { dir: 'D:\\集合' });
  assert.equal(urls.length, 0);
  h.click('close');
  h.FL.st.jobs = [{ project: b.id, node: 'local-pc', place: { from: 'all' } }];
  const old = h.open('denoise', { dir: 'D:\\集合' });
  assert.deepEqual(urls, ['/api/media/files?project=two']);
  const folder = h.part('[data-folder]'); folder.value = 'movie'; await h.d().onchange({ target: folder });
  later.resolve({ ...files, recent: videos[2] }); await old;
  assert.match(h.part('[data-source]').innerHTML, /data-index="1" checked/);
  h.node.projects[1] = { ...a, path: 'D:\\别的' };
  await h.click('send'); assert.equal(h.posts.length, 0);
  assert.match(h.part('[data-status]').textContent, /文件夹变了/);
});

test('搜索时仍看得见已选视频，刷新不会把移走的片子偷偷换成另一段，切走后不能误派', async () => {
  let current = true, result = { ...files, videos: [...videos, ...Array.from({ length: 8 }, (_, i) => i + '.mov')] };
  const h = page({ api: async () => result });
  await h.open('denoise', { current: () => current });
  assert.match(h.part('[data-source]').innerHTML, /按文件名查找/);
  assert.match(h.part('[data-chosen]').innerHTML, /已选「原片\/第3集.mp4」/);
  h.choose(2);
  assert.match(h.part('[data-chosen]').innerHTML, /已选「第10集 &amp; &lt;花絮&gt;.mp4」/);
  result = { ...files, videos: videos.slice(0, 2) };
  await h.click('refresh');
  assert.match(h.part('[data-status]').textContent, /移走/);
  assert.ok(h.part('[data-vt="send"]').disabled);
  await h.click('send');
  h.choose(0); current = false;
  await h.click('send');
  assert.match(h.part('[data-status]').textContent, /文件夹变了/);
  assert.equal(h.posts.length, 0);
});

test('连点只派一次，旧版节点原话保留且能去更新；额外要求缺账号时能去加账号', async () => {
  const reply = deferred(), calls = [];
  const old = '这台电脑上的回环版本太旧，用不了一键模板：先更新回环';
  const h = page({ vps: (_, args) => { calls.push(args.body); return reply.promise; } });
  await h.open('denoise');
  const first = h.click('send'); await h.click('send');
  assert.equal(calls.length, 1);
  reply.reject(Object.assign(Error('版本问题'), { data: { error: old } })); await first;
  assert.equal(h.part('[data-status]').textContent, old);
  assert.match(h.part('[data-status]').innerHTML, /去更新/);
  await h.click('update'); assert.deepEqual(h.nav, ['settings', 'check']);
  const n = page({ vps: async () => { throw Error('executor 不在节点的执行者列表中'); } });
  n.node.executors = [{ id: 'codex' }];
  await n.open('denoise'); n.type('顺便调亮'); await n.click('send');
  assert.match(n.part('[data-status]').textContent, /需要 AI/);
  n.click('account'); assert.deepEqual(n.nav, ['claude']);
});

const finished = {
  id: 'job1', status: 'applied', title: '降噪：第3集.mp4', mode: 'write', executor: 'codex',
  node: 'local-pc', cwd: 'node:local-pc/movie', project: 'movie', fileList: [], log: '', risk: [], prompt: '给选中的视频降噪',
  recipe: { id: 'denoise', files: [recent] }, recipeRun: { id: 'denoise', notes: ['原画面保留 <无损>'] },
  outputs: 3, outputList: [{ path: '第3集.mp4', size: 25000 }, { path: '封面.jpg', size: 20500 }, { path: '说明.txt', size: 123 }],
};

// 用卡片实际渲染的按钮走任务页的点击处理、模板弹窗和 flDispatch。
function nextButtons(h, d) {
  h.T.mode = 'task'; h.T.job = d.id; h.FL.detail[d.id] = d;
  const card = h.colHtml(d.id, d, d);
  const buttons = [...card.matchAll(/<button ([^>]*data-lpt="video-next"[^>]*)>([^<]+)<\/button>/g)];
  return { card, labels: buttons.map(m => m[2]), async click(index) {
    const dataset = Object.fromEntries([...buttons[index][1].matchAll(/data-(\w+)="([^"]*)"/g)].map(([, k, v]) => [k, v]));
    for (const fn of h.clicks) await fn({ target: { closest: s => s === '[data-lpt]' ? { dataset } : null } });
  } };
}

const shots = [['concat', '把这个文件夹的镜头拼起来'], ['subtitle', '给这个视频加字幕']];
const portrait = ['resize', '改成竖屏 9:16'];
for (const [id, steps] of [
  ['denoise', shots], ['resize', shots], ['concat', [['subtitle', '给成片加字幕'], portrait]], ['subtitle', [portrait]],
]) test('接着做：' + id + ' 的每颗胶囊都带回原单的文件夹，确认后才按模板派出', async () => {
  const file = '成品/镜头-' + id + '.mp4', output = '输出/old/' + file, subtitle = output.replace('.mp4', '.srt');
  for (const [index, [to]] of steps.entries()) {
    const urls = [], h = page({ api: async url => {
      urls.push(url);
      return { ...files, videos: [...videos, output], subtitles: [...files.subtitles, subtitle] };
    } });
    h.node.executors = [{ id: 'claude' }, { id: 'codex' }];
    h.node.projects = [{ ...movie, id: 'other' }, movie];
    const d = { ...finished, id: 'old', status: id === 'denoise' ? 'applied' : 'done', subdir: '原片',
      recipe: id === 'concat' ? undefined : { id, files: [recent] }, recipeRun: id === 'resize' ? undefined : { id },
      outputList: [{ path: '图.jpg' }, { path: '.preview/低清.mp4' }, { path: file }, { path: '说明.txt' }], outputs: 4 };
    const next = nextButtons(h, d);
    assert.deepEqual(next.labels, steps.map(s => s[1]));
    assert.match(next.card, /说明\.txt.*role="group" aria-label="接着做".*aria-haspopup="dialog"/s);
    await next.click(index);
    assert.ok(h.d()?.open);
    assert.match(h.d().innerHTML, /文件夹：片子/);
    assert.equal(h.posts.length, 0);
    assert.equal(h.part('[data-vt="send"]').disabled, false);
    if (to === 'concat') {
      assert.deepEqual(urls, []);
      assert.match(h.part('[data-source]').textContent, /最外层的镜头.*最新的一版.*其余用原片/);
      assert.doesNotMatch(h.part('[data-source]').innerHTML, /data-index/);
      h.click('option', { key: 'fade', value: 'yes' });
    } else {
      assert.deepEqual(urls, ['/api/media/files?project=movie']);
      assert.match(h.part('[data-source]').innerHTML, /data-index="3" checked/);
      assert.ok(h.part('[data-chosen]').innerHTML.includes('已选「' + output + '」'));
      if (to === 'subtitle') assert.ok(h.part('[data-chosen]').innerHTML.includes('value="' + subtitle + '" selected'));
      else assert.match(h.d().innerHTML, /data-value="9:16" aria-pressed="true"/);
    }
    await h.click('send');
    const [body] = h.posts;
    assert.deepEqual([body.node, body.project, body.executor, body.mode, body.needs_approval], ['local-pc', 'movie', 'codex', 'write', true]);
    assert.equal(body.subdir, to === 'concat' ? '原片' : undefined);
    assert.deepEqual(body.recipe, to === 'concat' ? { id: 'concat', files: [], latest: true, opts: { fade: 'yes' } }
      : to === 'subtitle' ? { id: 'subtitle', files: [output], subtitle, opts: { fontSize: 'normal', place: 'bottom' } }
      : { id: 'resize', files: [output], opts: { size: '9:16', fill: 'blur' } });
    checkRecipe(body.recipe);
    assert.ok(!WORDS.test(body.prompt), '不能触发自动接上游，否则会覆盖按每个镜头最新一版拼');
    assert.deepEqual(h.nav, ['flow', 'job1']);
  }
});

test('接着做只给本机已做成且仍有视频的模板单，不凭标题、封面、音频或预览猜测', () => {
  const h = page();
  for (const patch of [
    ...['failed', 'cancelled', 'queued', 'running', 'awaiting', 'rejected', 'conflict'].map(status => ({ status })),
    { node: 'other' }, { project: '' }, { outputsDropped: true }, { reverted: {} }, { reverting: {} },
    { outputs: 0, outputList: [] }, { outputList: undefined }, { outputList: [{ path: '空.mp4', size: 0 }] },
    { outputList: [{ path: '封面.jpg' }, { path: '声音.mp3' }, { path: '说明.txt' }, { path: '.preview/低清.mp4' }] },
    { recipe: undefined, recipeRun: undefined }, { recipe: { id: 'docs' }, recipeRun: undefined },
  ]) assert.deepEqual(nextButtons(h, { ...finished, ...patch }).labels, [], JSON.stringify(patch));
});

test('接着做找不到成品时不偷选最近的片，刷新可找回，恢复原样后不能继续派', async () => {
  const path = '输出/job1/字幕版.mp4';
  let result = files;
  const h = page({ api: async () => result });
  h.node.executors = [{ id: 'codex' }];
  const d = { ...finished, recipe: { id: 'subtitle' }, recipeRun: undefined, outputs: [{ path }], outputList: undefined };
  await nextButtons(h, d).click(0);
  assert.match(h.part('[data-status]').textContent, /没找到这次做好的视频/);
  assert.doesNotMatch(h.part('[data-source]').innerHTML, / checked/);
  assert.ok(h.part('[data-vt="send"]').disabled);
  result = { ...files, videos: [path, ...videos] }; await h.click('refresh');
  assert.match(h.part('[data-source]').innerHTML, /data-index="0" checked/);
  h.FL.detail[d.id] = { ...d, outputsDropped: true }; await h.click('send');
  assert.equal(h.posts.length, 0);
});

test('接着做按文件夹拼仍遵守账号和文件夹限制，切到另一单不能派出', async () => {
  const h = page();
  h.node.executors = [{ id: 'codex' }];
  h.node.projects = [{ ...movie, allowedExecutors: ['claude'] }];
  await nextButtons(h, finished).click(0);
  assert.equal(h.part('[data-vt="send"]').disabled, false);
  assert.match(h.part('[data-ai]').textContent, /也能按固定做法处理/);
  h.click('close');
  h.node.projects = [{ ...movie, allowedExecutors: [] }];
  await nextButtons(h, finished).click(0);
  assert.ok(h.part('[data-vt="send"]').disabled);
  assert.match(h.part('[data-ai]').textContent, /请先在电脑上授权/);
  await h.click('send');
  assert.equal(h.posts.length, 0);
  h.click('close');
  h.node.projects = [movie];
  await nextButtons(h, finished).click(0);
  h.T.job = 'other'; await h.click('send');
  assert.match(h.part('[data-status]').textContent, /请关闭后重新选择/);
  assert.equal(h.posts.length, 0);
});

test('拼接结果只说一次缺哪段、部分片和接力进展，可查看两张新单或登录后重跑', () => {
  const h = page();
  const paint = concat => {
    const d = { ...finished, status: 'done', title: '拼接', waitFor: ['a', 'b', 'c', 'd'], recipe: { id: 'concat', files: [] },
      answer: concat.message, concat, recipeRun: { id: 'concat', joined: 3, issues: [{ job: 'b', file: '<坏片>.mp4', reason: '读不出时长' }] },
      outputList: [{ path: '拼接-部分.mp4', size: 100 }], outputs: 1 };
    return h.colHtml(d.id, d, d);
  };
  const message = '镜头 2 没做成，先把其余 3 段拼好了（拼接-部分.mp4）。镜头 2 已交给 Codex 接着做，做好后会自动重拼全片。';
  const partial = paint({ message, relays: [{ num: 2, id: 'relay2' }], rejoin: 'rejoin' });
  assert.equal(partial.split(message).length, 2);
  assert.match(partial, /data-lp-job="relay2".*看镜头 2 的接力单.*data-lp-job="rejoin".*查看重拼单/);
  assert.match(partial, /镜头 2.*&lt;坏片&gt;.mp4.*读不出时长/);
  assert.match(partial, /data-path="输出\/job1\/拼接-部分.mp4"/);
  assert.doesNotMatch(partial, /固定配方直接做好|去登录 AI 账号|<坏片>/);
  const login = paint({ message: '镜头 2 没做成，这台电脑还没登录 AI 账号，登录后点重跑。', needsLogin: true });
  assert.match(login, /去登录 AI 账号.*data-act="fl-retry".*data-id="job1">重跑/);
  assert.doesNotMatch(login, /会自动重拼全片/);
  h.FL.st.executors = [{ id: 'codex', name: 'Codex' }];
  const relay = { ...finished, title: '接力 · 镜头 2', relayFor: 'merge', status: 'running', recipeRun: undefined, outputs: 0, outputList: [] };
  assert.match(h.colHtml(relay.id, relay, relay), /lp-meta.*<span>Codex<\/span>/);
});
test('单子详情兼容输出清单和项目相对路径，显示模板说明、进度、图、视频、对比和原有恢复入口', () => {
  const h = page(), paint = patch => {
    const d = { ...finished, ...patch }; return h.colHtml(d.id, d, d);
  };
  const result = paint();
  assert.match(result, /固定配方直接做好，没用 AI.*原画面保留 &lt;无损&gt;/s);
  assert.match(result, /输出\/job1\/第3集\.mp4/); assert.match(result, /输出\/job1\/封面\.jpg/);
  assert.match(result, /说明\.txt/); assert.match(result, /原片\/第3集\.mp4/);
  assert.match(result, /前后对比/); assert.match(result, /打开所在文件夹/); assert.match(result, /不满意，恢复原样/);
  assert.doesNotMatch(result, /local-pc|ffmpeg|recipe|spec/);
  const alt = paint({ outputs: [{ path: '输出/job1/合成.mp4', size: 300 }], outputList: undefined });
  assert.match(alt, /data-path="输出\/job1\/合成.mp4"/); assert.doesNotMatch(alt, /输出\/job1\/输出|object Object/);
  assert.doesNotMatch(paint({ outputsDropped: true }), /打开所在文件夹|data-lpm|不满意，恢复原样/);
  assert.doesNotMatch(paint({ node: 'remote' }), /data-lpm/);
  const handoff = { recipeRun: { id: 'denoise', handoff: true } };
  assert.match(paint(handoff), /固定配方没做成，已交给 AI 接着做.*去加账号/s);
  h.node.executors.push({ id: 'codex' }); assert.doesNotMatch(paint(handoff), /去加账号/);
  // 补了要求的模板单是按设计交给 AI，不是配方失败；拼接缺片（带 issues）仍说没做成（N2 ⑦ 走查）
  const asked = paint({ ...handoff, recipe: { id: 'denoise', files: [recent], extra: '响度统一到 -16 LUFS' } });
  assert.match(asked, /你补了要求：模板先看好素材，再交给 AI 照你的要求做/); assert.doesNotMatch(asked, /固定配方没做成/);
  // 实际窗口拿到的是本机记录里的记号 asked，不是原话
  assert.match(paint({ ...handoff, recipe: { id: 'denoise', files: [recent], asked: true } }), /你补了要求：模板先看好素材/);
  assert.match(paint({ recipeRun: { id: 'concat', handoff: true, issues: [{ job: 'u', reason: '读不出' }] }, recipe: { id: 'concat', files: [recent], extra: '加转场' } }), /固定配方没做成/);
  const progress = paint({ status: 'running', recipeRun: undefined, outputs: undefined, outputList: undefined,
    progress: { status: 'running', percent: 43, etaSec: 120 }, pace: '处理中 43%，还要约 2 分钟' });
  assert.match(progress, /lp-status.*处理中 43%，还要约 2 分钟/s); assert.doesNotMatch(progress, /object Object|直接做好/);
  assert.equal(progress.match(/处理中 43%/g).length, 1);
  const queued = paint({ status: 'queued', recipe: undefined, recipeRun: undefined, outputs: undefined, outputList: undefined,
    progress: 'local-pc', pace: '正在做 4 单，你排在第 1 个' });
  assert.match(queued, /lp-status.*正在做 4 单，你排在第 1 个/s);
  assert.doesNotMatch(queued, /local-pc|直接做好/);
  const { recipe, recipeRun, ...summary } = finished;
  assert.match(h.colHtml(finished.id, finished, summary), /固定配方直接做好，没用 AI/);
  assert.doesNotMatch(h.colHtml(finished.id, finished, { ...summary, upd: 2 }), /直接做好/);
});

test('真实详情加载补回本机片单和处理结果，已有字段优先，错单、过期回复和读取失败不破坏正常详情', async () => {
  const saved = { ...finished, upd: 2, recipe: undefined, recipeRun: undefined };
  const got = { id: 'job1', project: 'movie', recipe: finished.recipe, recipeRun: finished.recipeRun };
  let response = saved, reply = got, seen = 0;
  const h = page({ vps: async () => response, api: async url => {
    assert.equal(url, '/api/media/job?project=movie&job=job1'); seen++; return reply;
  } });
  await h.ctx.loadFlowJob('job1');
  assert.deepEqual(h.FL.detail.job1.recipe, finished.recipe); assert.equal(seen, 1);
  await h.ctx.loadFlowJob('job1'); assert.equal(seen, 1);
  const delayed = deferred();
  response = { ...saved, upd: 3 }; reply = delayed.promise;
  const stale = h.ctx.loadFlowJob('job1'); await new Promise(resolve => setImmediate(resolve));
  response = { ...finished, upd: 4 }; await h.ctx.loadFlowJob('job1');
  delayed.resolve({ ...got, recipeRun: { handoff: true } }); await stale;
  assert.equal(h.FL.detail.job1.upd, 4); assert.equal(h.FL.detail.job1.recipeRun.handoff, undefined);
  response = { ...saved, upd: 5 }; reply = { ...got, id: 'wrong' }; await h.ctx.loadFlowJob('job1');
  assert.equal(h.FL.detail.job1.recipe, undefined);
  h.ctx.api = async () => { throw Error('没拿到'); }; await h.ctx.loadFlowJob('job1');
  assert.equal(h.FL.detail.job1.status, 'applied'); assert.equal(h.FL.detail.job1.loadError, undefined);
});

test('开跑前能核对原片、字幕和额外要求，进度刷新不查存档，确认没用模板的单不重复查', async () => {
  let count = 0;
  const h = page({ api: async () => { count++; return { id: 'job1', project: 'movie' }; } });
  const job = { id: 'job1', node: 'local-pc', project: 'movie' };
  const recipe = { id: 'subtitle', files: [recent], subtitle: '原片/第3集.srt', extra: '把 <标题> 放大' };
  const awaiting = await h.media.detail({ ...job, status: 'awaiting-start', start: { recipe } });
  assert.match(h.media.receipt(awaiting), /第3集.mp4.*第3集.srt.*把 &lt;标题&gt; 放大.*去加账号/s);
  await h.media.detail({ ...job, status: 'running', log: '模板「改尺寸」处理中' });
  assert.equal(count, 0);
  const plain = { ...job, status: 'done', outputs: 1, outputList: [{ path: '图片.jpg' }], upd: 123 };
  const first = await h.media.detail(plain);
  await h.media.detail(plain, first);
  assert.equal(count, 1);
  assert.equal(h.media.receipt(first), '');
});

test('Code 完成的每轮只预览本机产出，子路径按实际工作目录匹配，删除项、只读步骤、源代码和远端项目不送去播放', () => {
  const h = page();
  const turn = { n: 2, endedAt: 2, status: 'completed', changedFiles: [
    { path: '输出/c1-2/成品.mp4', st: 'A' }, { path: '海报 & "引号".png', st: 'M' }, { path: '旧图.bmp', st: 'D' }, { path: '源码.ts' }],
    steps: [{ kind: 'read', file: '看过.mov' }, { kind: 'create', file: '输出/c1-2/成品.mp4' }, { kind: 'edit', file: '新片.mov' }] };
  const s = { id: 'c1', cwd: movie.path, env: 'local', turns: [turn], msgs: [], executor: 'codex' };
  const result = h.streamHtml(s);
  assert.equal((result.match(/data-lpm="view"/g) || []).length, 3);
  assert.match(result, /data-path="输出\/c1-2\/成品.mp4"/); assert.match(result, /data-job="c1-2"/);
  assert.match(result, /data-path="海报 &amp; &quot;引号&quot;.png"/); assert.match(result, /data-path="新片.mov"/);
  assert.doesNotMatch(result, /data-path="(?:看过.mov|旧图.bmp|源码.ts)"/);
  assert.match(h.media.code({ ...s, cwd: 'd:/片子/小样' }, turn), /data-path="小样\/新片.mov"/);
  assert.equal(h.media.code({ ...s, node: 'other' }, turn), '');
  assert.match(h.media.code({ ...s, cwd: 'D:\\片子副本' }, turn), /添加当前文件夹/);
  assert.equal(h.media.code(s, { n: 3, outputs: ['../逃逸.mov', 'D:/越界.mp4'] }), '');
  assert.equal(h.media.code(s, { n: 3, outputs: ['删掉.mov', '私密.mov'], changedFiles: [
    { path: '删掉.mov', st: 'D' }, { path: '私密.mov', private: true }], steps: [{ kind: 'create', file: '删掉.mov' }] }), '');
  assert.match(h.media.code(s, { n: 3, outputs: [{ path: '输出/c1-3/预告.webm' }] }), /data-path="输出\/c1-3\/预告.webm"/);
});

const pause = () => new Promise(resolve => setImmediate(resolve));
function player(h) {
  const old = h.ctx.document.createElement, videos = [], draws = [], pics = [];
  h.ctx.document.createElement = tag => {
    if (tag === 'canvas') return { getContext() { return { drawImage: (...args) => draws.push(args) }; }, toDataURL() { return '帧' + draws.length; } };
    if (tag === 'video' || tag === 'img' || tag === 'audio') {
      const el = { tag, removeAttribute(k) { delete this[k]; } };
      if (tag === 'video' || tag === 'audio') {
        Object.assign(el, { videoWidth: 1920, videoHeight: 1080, duration: 10, readyState: 4, currentTime: 0,
          pause() { this.paused = true; }, load() { this.unloaded = true; } });
        videos.push(el);
      } else { Object.assign(el, { naturalWidth: 100, naturalHeight: 100 }); pics.push(el); }
      return el;
    }
    return old(tag);
  };
  const stage = h.part('.lp-view-stage');
  stage.replaceChildren = el => { stage.el = el; };
  const click = view => h.d().onclick({ target: { closest: () => ({ dataset: { view } }) } });
  const pathOf = () => new URL(stage.el.src, 'http://localhost').searchParams.get('path');
  return { videos, pics, draws, stage, click, pathOf };
}

test('视频只在窗口取帧，同路径同修改标记只解码一次，覆盖后重新取帧，图片也能显示', async () => {
  let tag = '修改一', requests = 0;
  const h = page({ fetch: async (url, opt) => {
    assert.equal(opt.method, 'HEAD'); assert.match(url, /^\/api\/media\/file\?project=movie&path=/);
    requests++;
    return { ok: true, headers: { get: k => k === 'etag' && tag } };
  } });
  const { videos, draws, pics } = player(h);
  const get = () => h.media.thumbnail('movie', videosPath);
  const videosPath = '输出/片段 #3.mov';
  const first = get(), same = get(); await pause();
  assert.equal(videos.length, 1);
  const v = videos[0]; assert.equal(v.muted, true);
  assert.equal(new URL(v.src, 'http://localhost').searchParams.get('path'), videosPath);
  v.onloadedmetadata(); assert.equal(v.currentTime, 1);
  v.seeking = true; v.onloadeddata(); assert.equal(draws.length, 0);
  v.seeking = false; v.onseeked();
  assert.deepEqual(draws[0].slice(1), [0, 0, 360, 203]); assert.equal(v.unloaded, true);
  assert.equal(await first, '帧1'); assert.equal(await same, '帧1'); assert.equal(await get(), '帧1');
  tag = '修改二'; const next = get(); await pause(); videos[1].onloadeddata(); assert.equal(await next, '帧2');
  const photo = h.media.thumbnail('movie', '图.webp'); await pause(); pics[0].onload();
  assert.equal(await photo, '帧3'); assert.equal(requests, 5);
});

test('只给快滚到的卡片取帧，最多同时解码三个，重画后丢掉已移除的卡片', async () => {
  const watched = new Set(), requests = [];
  let callback;
  class Observer {
    constructor(fn, opts) { if (opts?.rootMargin) callback = fn; }
    observe(el) { if (el.dataset?.project) watched.add(el); }
    unobserve(el) { watched.delete(el); }
  }
  const h = page({ IntersectionObserver: Observer, fetch: async url => {
    requests.push(url); return { ok: true, headers: { get: () => '一样' } };
  } });
  const { videos } = player(h);
  const cards = Array.from({ length: 6 }, (_, i) => ({
    isConnected: true, dataset: { project: 'movie', path: i + '.mov' },
    img: { hidden: true }, querySelector() { return this.img; },
  }));
  const root = { querySelectorAll: () => cards.filter(c => c.isConnected && !c.dataset.bound) };
  h.media.mount(root);
  assert.equal(watched.size, 6);
  assert.equal(requests.length, 0);
  callback(cards.slice(0, 5).map(target => ({ target, isIntersecting: true })));
  await pause();
  assert.equal(videos.length, 3);
  assert.equal(watched.size, 1);
  cards[0].isConnected = cards[3].isConnected = cards[5].isConnected = false;
  h.media.mount(root);
  assert.equal(watched.size, 0);
  videos[0].onloadeddata(); await pause();
  assert.equal(cards[0].img.hidden, true);
  assert.equal(videos.length, 4);
  assert.ok(requests.at(-1).endsWith('4.mov'));
  for (const v of videos.slice(1)) v.onloadeddata();
  await pause();
  assert.deepEqual(cards.map(c => c.img.hidden), [true, false, false, true, false, true]);
  assert.equal(requests.length, 4);
});

test('整块重画换掉卡片后，取到过的缩略图同步画上，不先变空再回来', async () => {
  let callback;
  class Observer {
    constructor(fn, opts) { if (opts?.rootMargin) callback = fn; }
    observe() {} unobserve() {}
  }
  const h = page({ IntersectionObserver: Observer, fetch: async () => ({ ok: true, headers: { get: () => '一样' } }) });
  const { videos } = player(h);
  const card = () => ({ isConnected: true, dataset: { project: 'movie', path: '输出/a.mov' }, img: { hidden: true }, querySelector() { return this.img; } });
  const first = card();
  h.media.mount({ querySelectorAll: () => [first] });
  callback([{ target: first, isIntersecting: true }]); await pause();
  videos[0].onloadeddata(); await pause();
  assert.equal(first.img.hidden, false);
  first.isConnected = false;
  const again = card();
  h.media.mount({ querySelectorAll: () => [again] });
  assert.equal(again.img.hidden, false); // 还没核对修改标记就已经有图
  assert.equal(again.img.src, first.img.src);
});

test('成品与原片切换保留播放位置，换片和关闭释放播放器，系统打开只传登记编号和原始相对路径', async () => {
  const sent = [];
  const h = page({ api: async (url, opt) => { sent.push([url, opt.method, json(opt.body)]); return {}; } });
  const { stage, pathOf, click } = player(h);
  const out = '输出/job1/第3集.mp4';
  h.media.view({ project: 'movie', path: out, job: 'job1' }, [recent]);
  assert.match(h.d().innerHTML, /原片.*成品/s);
  const v = stage.el; assert.equal(pathOf(), out); assert.ok(v.controls); v.currentTime = 3.5;
  click('before'); assert.equal(v.unloaded, true); assert.equal(pathOf(), recent);
  stage.el.onloadedmetadata(); assert.equal(stage.el.currentTime, 3.5);
  await click('system'); click('after'); assert.equal(pathOf(), out);
  const last = stage.el; click('close'); assert.ok(last.unloaded); assert.equal(h.d(), undefined);
  for (const fn of h.events.click)
    await fn({ target: { closest: sel => sel === '[data-lpm]' ? { dataset: { lpm: 'folder', project: 'movie', job: 'job1' } } : null } });
  assert.deepEqual(sent, [['/api/media/open', 'POST', { project: 'movie', path: recent }], ['/api/media/open', 'POST', { project: 'movie', job: 'job1' }]]);
});

test('解码失败保留系统播放器，低清只转一次，迟到的预览不覆盖已切换的原片', async () => {
  const sent = [], late = deferred(), path = '输出/job1/成品.mov', preview = '输出/job1/.preview/成品.mp4';
  const h = page({ api: async (url, opt) => {
    sent.push([url, json(opt.body)]); return sent.length === 1 ? late.promise : { path: preview };
  } });
  const { stage, pathOf, click } = player(h);
  h.media.view({ project: 'movie', path, job: 'job1' }, [recent]);
  const old = stage.el.onerror();
  assert.match(h.d().innerHTML, /用电脑上的播放器打开/);
  click('before'); late.resolve({ path: preview }); await old; assert.equal(pathOf(), recent);
  click('after'); await stage.el.onerror(); assert.equal(pathOf(), preview);
  await stage.el.onerror(); assert.equal(sent.length, 2); assert.equal(stage.el, undefined);
  await click('system');
  assert.deepEqual(sent[0], ['/api/media/preview', { project: 'movie', path, job: 'job1' }]);
  assert.deepEqual(sent.at(-1), ['/api/media/open', { project: 'movie', path }]);
  click('close');
  h.media.view({ project: 'movie', path: '单独的.mp4' }, []);
  await stage.el.onerror(); assert.equal(sent.length, 3);
  assert.match(h.d().innerHTML, /用电脑上的播放器打开/);
});

test('低清预览没生成出来时说清原因，指向电脑上的播放器', async () => {
  const h = page({ api: async () => { throw new Error('转码超时。'); } });
  const { stage } = player(h);
  h.media.view({ project: 'movie', path: '输出/job1/成品.mxf', job: 'job1' }, []);
  await stage.el.onerror();
  assert.equal(h.part('[role="status"]').textContent,
    '窗口里播不了这个格式。低清预览也没生成出来：转码超时。可以点下面的「用电脑上的播放器打开」。');
});

test('多段拼接可逐段对比，关窗后迟到的转码不重建播放器，图片在窗口查看', async () => {
  const late = deferred();
  let signal;
  const h = page({ api: (_, opts) => { signal = opts.signal; return late.promise; } });
  const { stage, videos, pics, click, pathOf } = player(h);
  h.media.view({ project: 'movie', path: '输出/j/成品.mov', job: 'j', index: '0' }, [recent, '第4集.mov']);
  assert.match(h.d().innerHTML, /选择对比的原片/);
  const pick = h.part('select');
  pick.value = '1'; pick.onchange();
  assert.equal(pathOf(), '第4集.mov');
  assert.ok(videos[0].unloaded);
  const pending = stage.el.onerror();
  assert.equal(signal.aborted, false);
  click('close');
  assert.equal(signal.aborted, true);
  late.resolve({ path: '输出/j/.preview/预览.mp4' }); await pending;
  assert.equal(videos.length, 2);
  assert.equal(stage.el, undefined);
  h.media.view({ project: 'movie', path: '输出/j/封面.jpg', job: 'j' }, []);
  assert.equal(pathOf(), '输出/j/封面.jpg');
  assert.equal(pics[0].alt, '封面.jpg');
  assert.doesNotMatch(h.d().innerHTML, /前后对比/);
  click('close'); assert.equal(pics[0].src, undefined);
});
test('做完了一个文件都没出（坏片交给 AI 也做不了）：写「没有出片」，没东西可恢复就不给恢复按钮；还在跑时照旧「还没有文件」（N2 ⑦ 走查）', () => {
  const h = page(), paint = patch => { const d = { ...finished, ...patch }; return h.colHtml(d.id, d, d); };
  const none = { outputs: 0, outputList: [], recipeRun: { id: 'denoise', handoff: true } };
  const done = paint({ ...none, status: 'done' });
  assert.match(done, /这一单没有出片/);
  assert.doesNotMatch(done, /还没有文件|data-lpt="restore"|输出在/, '空的输出文件夹节点已删，不再指过去');
  assert.match(paint({ ...none, status: 'done', files: 1 }), /data-lpt="restore"/, '改过小文件的照样能恢复');
  const running = paint({ ...none, status: 'running' });
  assert.match(running, /还没有文件/); assert.doesNotMatch(running, /没有出片/);
});

test('镜头补救卡跟着原因出按钮，原始报错转义，部分片选为成品后才用它接着做', () => {
  const h = page();
  assert.ok(html.indexOf('loop/loop-shots.js') >= 0 && html.indexOf('loop/loop-shots.js') < html.indexOf('loop/loop-task.js'));
  const message = '镜头 2 没做成。';
  const d = { ...finished, status: 'done', title: '拼接', recipe: { id: 'concat', files: [] },
    answer: message, concat: { message, partial: finished.id, open: true }, outputs: 1,
    shots: [{ original: 'up1', source: 'up1' }, { original: 'up2', source: 'up2', last: 'fix', relay: 'fix',
      reason: '「坏片.mp4」读不出文件。AI 账号额度用完了', action: 'quota' }, { path: '介绍 & 结尾.mp4' }],
    outputList: [{ path: '拼接-部分.mp4', size: 100 }], recipeRun: { id: 'concat', issues: [{ job: 'up2', file: '坏片.mp4', reason: '读不出文件' }] } };
  const paint = () => h.colHtml(d.id, d, d);
  const card = paint();
  assert.match(card, /还有 1 个镜头要补.*镜头 2.*坏片.mp4.*额度用完.*data-shot="shot-retry".*data-num="2">等额度恢复后重做/s);
  assert.match(card, /用我自己的文件.*查看接力单.*就用现在这版.*查看镜头顺序和来源.*介绍 &amp; 结尾/s);
  assert.doesNotMatch(card, /给成片加字幕|改成竖屏 9:16|local-pc|recipe|ffprobe|>relay</);
  Object.assign(d.shots[1], { action: 'login', reason: '账号过期' });
  assert.match(paint(), /账号过期.*data-lp-nav="claude">去登录.*重做这个镜头/s);
  Object.assign(d.shots[1], { action: 'authorize', reason: '文件夹还没允许' });
  assert.match(paint(), /data-lp-nav="settings">去授权/);
  Object.assign(d.shots[1], { action: 'file', reason: '读不出时长' });
  assert.match(paint(), /读不出时长.*换原片（用我自己的文件）/s);
  Object.assign(d.shots[1], { action: 'retry', reason: '<意料之外的错误>' });
  assert.match(paint(), /&lt;意料之外的错误&gt;.*重做这个镜头/);
  assert.doesNotMatch(paint(), /<意料之外的错误>|去授权|>去登录</);
  d.shots[1].working = 'busy';
  assert.match(paint(), /正在补.*查看进度/);
  assert.doesNotMatch(paint(), /data-shot="shot-retry"/);
  d.concat = { open: true, needsLogin: true, message: '还有额外要求，请先登录' };
  d.shots[1] = { source: 'fixed', original: 'up2' };
  assert.match(paint(), /还有额外要求，请先登录.*去登录.*data-act="fl-retry"/s);
  d.concat = { accepted: d.id, partial: d.id, message: '已选好。' };
  assert.match(paint(), /已把这版部分片定为成品.*撤回选择.*给成片加字幕/s);
  assert.doesNotMatch(paint(), /data-shot="shot-(retry|file)"/);
  d.concat = { full: 'new-film', rejoin: 'new-film', message: '已拼好。' };
  assert.match(paint(), /data-lp-job="new-film">查看全片/);
  assert.doesNotMatch(paint(), /给成片加字幕|就用现在这版/);
});

test('补片操作只对当前单生效，电脑传文件流，手机按电脑给的权限显示重做、选定和撤回', async () => {
  const posts = [], uploads = [], loads = [];
  const h = page({
    vps: async (url, options) => { posts.push([url, json(options.body)]); return { id: 'job1' }; },
    fetch: async (url, options) => { uploads.push([url, options]); return { ok: true, json: async () => ({ id: 'job1' }) }; },
    reload: id => loads.push(id),
  });
  h.run('loadFlowJob = async id => reload(id); fwLoad = async () => reload("needs"); LPT.repaint = () => {};');
  const d = { ...finished, concat: { open: true, partial: finished.id }, shots: [{ path: '片头.mp4' }, { source: 'up', reason: '没交片' }] };
  h.FL.detail[d.id] = d;
  h.T.mode = 'task'; h.T.job = d.id;
  const file = { name: '我选的.MP4' };
  h.ctx.document.createElement = tag => h.add(tag, { files: [file], click() { this.onchange(); } });
  const click = async (shot, num = 2) => {
    const b = { dataset: { shot, num, id: d.id }, closest(sel) { return sel === '[data-shot]' ? this : null; } };
    for (const fn of h.events.click) await fn({ target: b });
  };
  await click('shot-file');
  assert.equal(uploads.length, 1, JSON.stringify(h.notices));
  assert.equal(uploads[0][0], '/api/media/shot?project=movie&job=job1&num=2&ext=mp4');
  assert.equal(uploads[0][1].body, file);
  assert.equal(posts.length, 0);
  h.ctx.document.documentElement.dataset.phone = '1';
  const draw = () => h.ctx.LPShots.render(d);
  assert.doesNotMatch(draw(), /data-shot=/, '尚未拿到手机权限时不显示操作');
  h.ctx.LoopPhone = { can: (method, url, act) => method === 'POST' && url === '/flow/action' && ['shot-accept', 'shot-retry'].includes(act) };
  assert.match(draw(), /重做这个镜头.*就用现在这版/);
  assert.doesNotMatch(draw(), /用我自己的文件/);
  await click('shot-file');
  assert.equal(uploads.length, 1);
  d.concat.partialBlock = '请在电脑上核对这版部分片';
  assert.match(draw(), /请在电脑上核对这版部分片/);
  assert.doesNotMatch(draw(), /就用现在这版/);
  await click('shot-accept', 0);
  assert.equal(posts.length, 0);
  delete d.concat.partialBlock;
  await click('shot-retry');
  await click('shot-accept', 0);
  d.concat.accepted = d.id;
  await click('shot-accept', 0);
  assert.deepEqual(posts, [
    ['/flow/action', { id: d.id, action: 'shot-retry', num: 2 }],
    ['/flow/action', { id: d.id, action: 'shot-accept', undo: false, partial: d.id }],
    ['/flow/action', { id: d.id, action: 'shot-accept', undo: true, partial: d.id }],
  ]);
  assert.deepEqual(loads, Array(4).fill([d.id, 'needs']).flat());
  d.concat = { open: true, phoneBlock: '请到电脑上处理', partial: d.id };
  assert.doesNotMatch(draw(), /data-shot=/);
  await click('shot-retry');
  await click('shot-accept', 0);
  assert.equal(posts.length, 3, '刷新后手机已经没有权限，旧按钮也不能操作');
  delete d.concat.phoneBlock;
  h.T.job = 'other';
  await click('shot-retry');
  assert.equal(posts.length, 3);
});

test('固定做法失败时保留原因、登录和重做入口，未处理的额外要求仍能看到', () => {
  const h = page();
  const d = { ...finished, status: 'failed', error: '固定做法没做成，读不出「第1段.mp4」。登录一个 AI 账号后点「重做」，可以让 AI 接着做。',
    recipeRun: { id: 'denoise', needsLogin: true }, outputs: 0, outputList: [], deferredExtra: '调亮<最后一帧>' };
  const html = h.colHtml(d.id, d, d);
  assert.match(html, /固定做法没做成.*读不出「第1段.mp4」.*登录一个 AI 账号/);
  assert.match(html, /这次只按固定做法处理.*调亮&lt;最后一帧&gt;.*data-lp-nav="claude">去登录.*data-act="fl-retry"/s);
  assert.doesNotMatch(html, /固定配方直接做好|<最后一帧>/);
});

test('非拼接模板先做固定部分，原回执、说明和登录后重做提示都保留', () => {
  const h = page();
  for (const id of ['denoise', 'resize', 'subtitle']) {
    const d = { ...finished, status: 'done', recipe: { id, files: ['片头.mp4'] },
      recipeRun: { id, notes: ['保留了<原声>'] }, deferredExtra: '最后一帧调亮' };
    const card = h.colHtml(d.id, d, d);
    assert.match(card, /固定配方直接做好，没用 AI.*保留了&lt;原声&gt;/s);
    assert.equal(card.match(/固定配方直接做好/g).length, 1);
    assert.match(card, /登录后点「重做」.*最后一帧调亮.*去登录.*data-act="fl-retry"/s);
    assert.doesNotMatch(card, /<原声>/);
  }
});

test('没出部分片的手机卡片能明确结束和撤回，恢复全片后只提示可以重做', async () => {
  const posts = [];
  const h = page({ vps: async (_, o) => { posts.push(json(o.body)); return { id: finished.id }; } });
  h.run('loadFlowJob = async () => {}; fwLoad = async () => {}; LPT.repaint = () => {};');
  const d = { ...finished, shots: [{ path: '坏片.mp4', reason: '读不出文件' }], concat: { open: true, partial: '' } };
  h.FL.detail[d.id] = d;
  h.T.mode = 'task'; h.T.job = d.id;
  h.ctx.document.documentElement.dataset.phone = '1';
  const draw = () => h.ctx.LPShots.render(d);
  const click = async () => {
    const b = { dataset: { shot: 'shot-accept', num: 0, id: d.id }, closest(sel) { return sel === '[data-shot]' ? this : null; } };
    for (const fn of h.events.click) await fn({ target: b });
  };
  assert.doesNotMatch(draw(), /不补了/);
  h.ctx.LoopPhone = { can: (method, url, act) => method === 'POST' && url === '/flow/action' && ['retry', 'shot-accept'].includes(act) };
  assert.match(draw(), /data-shot="shot-accept"[^>]*>不补了/);
  assert.doesNotMatch(draw(), /就用现在这版/);
  await click();
  d.concat = { dismissed: true, open: false, partial: '', message: '已选择不补了。' };
  assert.match(draw(), /撤回选择/);
  assert.doesNotMatch(draw(), /定为成品|data-shot="shot-retry"/);
  await click();
  assert.deepEqual(posts, [{ id: d.id, action: 'shot-accept', dismiss: true, undo: false },
    { id: d.id, action: 'shot-accept', undo: true }]);
  d.shots = [{ path: '修好.mp4' }];
  d.concat = { open: false, restored: true, message: '全片已恢复原样，点重做可以再拼。' };
  assert.match(draw(), /全片已恢复原样.*data-act="fl-retry"/s);
  assert.doesNotMatch(draw(), /查看全片|不补了|就用现在这版/);
});

test('四个模板在没登录或登录过期时都能点，写要求时掉线先重新确认只做固定部分', async () => {
  for (const { id } of RECIPES) {
    const h = page();
    h.node.executors = [{ id: 'codex', unavailableSlots: ['default'] }];
    await h.open(id);
    if (id === 'concat') h.choose(0);
    assert.equal(h.part('[data-vt="send"]').disabled, false, id);
    await h.click('send');
    assert.equal(h.posts[0].recipe.id, id);
    assert.equal(h.posts[0].executor, '');
    assert.equal(h.posts[0].recipe.extra, undefined);
    checkRecipe(h.posts[0].recipe);
  }
  const h = page();
  h.node.executors = [{ id: 'codex' }];
  await h.open('denoise');
  h.type('把片尾调亮');
  h.node.executors = [];
  await h.click('send');
  assert.equal(h.posts.length, 0);
  assert.equal(h.part('[data-vt="send"]').textContent, '先按固定做法做');
  await h.click('send');
  assert.equal(h.posts[0].deferredExtra, '把片尾调亮');
});
