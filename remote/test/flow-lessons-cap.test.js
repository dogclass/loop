'use strict';
// 2e ② M4：教训 / 规则删改带指纹；手记满了拒收；自动记的满了照挤、但回调发告知卡（验收标准 docs/acceptance/loop-2e-edit-needs.md）
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const L = require('../flow-lessons.js');

const repo = '/work/project';
function rig(t) {
  const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-lessons-cap-'));
  t.after(() => fs.rmSync(DIR, { recursive: true, force: true }));
  const full = [];
  return { DIR, full, mod: L({ DIR, onFull: (r, n) => full.push([r, n]) }) };
}
// 互不相似的一句：每句的数字都不一样，相似门禁（2f H1）不会合并
const distinct = i => `第 ${i} 条：模块 m${i} 的接口 api${i} 要先做参数校验 ${i * 7}`;

test('适用范围从文件和修好时的证据取，去重、统一斜杠、各留三个；平台必须有明确证据', t => {
  const { mod } = rig(t);
  const put = (i, opts) => mod.put(repo, { items: [distinct(i)], ...opts })[0].row;
  const first = put(1, { files: ['remote\\test\\a.JS', './remote/test/b.js', 'app.css'],
    ev: { files: ['app/theme.css', 'tools/do.ps1', 'lib/demo.ts'], fail: 'C:\\work\\do.ps1 退出了' }, platform: 'win32' });
  assert.deepEqual(first.scope, { exts: ['.js', '.css', '.ps1'], dirs: ['remote/test', 'app', 'tools'], platform: 'win32' });
  assert.equal(first.conf, 0.5);
  assert.deepEqual(put(2, { platform: 'win32' }).scope, { exts: [], dirs: [], platform: '' });
  let i = 3;
  for (const cmd of ['powershell -Command echo', 'build.ps1', 'compile.BAT'])
    assert.equal(put(i++, { cmd, platform: 'win32' }).scope.platform, 'win32', cmd);
  for (const fail of ['bwrap: failed', 'apt-get failed'])
    assert.equal(put(i++, { ev: { fail }, platform: 'linux' }).scope.platform, 'linux', fail);
  for (const opts of [{ cmd: 'npm test' }, { cmd: 'D:/work/run', platform: 'win32' },
    { ev: { fail: 'C:\\work\\app.js 报错' }, platform: 'win32' }, { ev: { fail: '/home/test/file' }, platform: 'linux' },
    { cmd: 'aptitude', platform: 'linux' }, { cmd: 'powershell', platform: 'linux' },
    { cmd: 'powershell', ev: { fail: 'bwrap: failed' } }, { cmd: 'apt', platform: '' }])
    assert.equal(put(i++, opts).scope.platform, '', JSON.stringify(opts));
  const long = put(i++, { ev: { files: ['tools/' + 'a'.repeat(86) + '.mjs'], fail: '报错'.repeat(120) + ' xcrun' }, platform: 'darwin' });
  assert.deepEqual(long.scope, { exts: ['.mjs'], dirs: ['tools'], platform: 'darwin' });
  assert.deepEqual([long.ev[0].files[0].length, long.ev[0].fail.length], [80, 200]);
});

test('排除只凭平台冲突或返工实改文件，说明线索只加分收窄上限，验收命令不参与范围筛选', t => {
  const { mod } = rig(t);
  mod.add(repo, { items: ['样式改动检查焦点颜色'], files: ['web/page.css'] });
  mod.add(repo, { items: ['导出样式单独检查打印颜色'], files: ['print/page.css'] });
  mod.add(repo, { items: ['脚本执行要保留参数'], files: ['tools/check.ps1'], cmd: 'powershell check.ps1' });
  const text = (text, job = {}) => mod.attach(repo, undefined, undefined, { text, ...job });
  // 平台冲突会排除；平台未知或相同时不排除
  assert.doesNotMatch(text('处理一下', { platform: 'linux' }), /脚本执行/);
  assert.match(text('处理一下', { platform: '' }), /脚本执行/);
  assert.match(text('处理一下', { platform: 'win32' }), /脚本执行/);
  // 任务说明里的片段不排除无关教训，只给对得上的加分并把上限收窄到 2 条
  assert.match(text('改 page.css', { platform: '' }), /焦点颜色/);
  assert.match(text('修 web/page.css', { platform: '' }).split('- ')[1], /焦点颜色/);
  assert.equal(text('修 web/page.css', { platform: '' }).split('\n').filter(s => s.startsWith('- ')).length, 2);
  assert.match(text('调整 WEB/page.css', { platform: 'linux' }).split('- ')[1], /焦点颜色/);
  assert.match(text('处理 TOOLS\\check.PS1', { platform: 'win32' }).split('- ')[1], /脚本执行/);
  // 只有返工 / 续做单真实改过的文件才用来排除
  for (const job of [{ files: [{ path: 'web/page.css' }] }, { files: ['web/page.css'] }]) {
    const s = text('再修一下', job);
    assert.match(s, /焦点颜色/);
    assert.doesNotMatch(s, /打印颜色|脚本执行/);
  }
  // 验收命令里的路径既不排除也不算线索
  const viaVerify = text('处理一下', { platform: '', verify: 'node print/test.js' });
  assert.match(viaVerify, /焦点颜色/);
  assert.match(viaVerify, /打印颜色/);
  assert.match(viaVerify, /脚本执行/);
});

test('J2 第 1 条：说明里引用文档、对象属性、e.g.、版本号、域名或验收命令路径都不会筛掉 .js + remote 教训；返工实改 .css / local/public 才排除', t => {
  const { mod } = rig(t);
  for (let i = 1; i <= 6; i++) {
    mod.add(repo, { kind: 'review', items: [`审查 ${distinct(i)}`], files: [`remote/r${i}.js`] });
    mod.add(repo, { kind: 'verify', items: [`验收 ${distinct(i + 10)}`], files: [`remote/v${i}.js`], cmd: 'node tools/guard.js' });
  }
  // 说明里的非文件片段和验收命令路径都不排除，也不算线索（每类仍附 5 条）
  for (const job of [
    { text: '按 docs/acceptance/loop-fe-adopt-1.md 的 J 单做' },
    { text: '检查 mech.lesIds 的记录逻辑' },
    { text: '排查 job.platform 传递问题' },
    { text: '补充边界情况 e.g. 空数组和空串' },
    { text: '兼容 1.2.x 旧格式数据' },
    { text: '修复 dogclass.cn 回调超时' },
    { text: '修一下逻辑', verify: 'node tools/guard.js' },
  ]) {
    const used = [];
    const prompt = mod.attach(repo, undefined, x => used.push(x), { platform: 'linux', ...job });
    assert.equal(used.filter(x => x.kind === 'review').length, 5, JSON.stringify(job));
    assert.equal(used.filter(x => x.kind === 'verify').length, 5, JSON.stringify(job));
    assert.match(prompt, /审查没过[\s\S]*验收没过/, JSON.stringify(job));
  }
  // 返工单真实改过的是 .css / local/public → .js + remote 教训全部排除
  assert.equal(mod.attach(repo, undefined, undefined, { text: '继续微调样式', files: ['local/public/loop.css'] }), '');
  assert.equal(mod.attach(repo, undefined, undefined, { text: '继续微调脚本', files: [{ path: 'local/public/app.js' }] }), '');
});

test('J2 第 2 条：说明没有文件线索、本机平台已知且和教训平台一致时，平台不算对上，每类上限仍是 5 条', t => {
  const { mod } = rig(t);
  for (const kind of ['review', 'verify']) {
    for (let i = 1; i <= 6; i++) {
      mod.add(repo, { kind, items: [`${kind} ${distinct(i)}`], files: [`remote/f${i}.js`], cmd: 'bwrap --ro-bind / /', platform: 'linux' });
    }
  }
  mod.add(repo, { kind: 'review', items: ['微软专用脚本坑'], files: ['tools/check.ps1'], cmd: 'powershell check.ps1', platform: 'win32' });
  const used = [];
  const out = mod.attach(repo, undefined, x => used.push(x), { text: '修登录页', platform: 'linux' });
  assert.doesNotMatch(out, /微软专用脚本坑/);
  assert.equal(used.filter(x => x.kind === 'review').length, 5);
  assert.equal(used.filter(x => x.kind === 'verify').length, 5);
});

test('J2 第 5 条：目录按前缀双向匹配，路径比较一律不分大小写、反斜杠归一', t => {
  const { mod } = rig(t);
  mod.add(repo, { items: ['子目录远程测试坑'], files: ['remote/test/flow.js'] });
  mod.add(repo, { items: ['上层远程目录坑'], files: ['remote/flow.js'] });
  mod.add(repo, { items: ['无关样式坑'], files: ['local/public/page.css'] });
  // 说明里写 remote/，范围是 remote/test 的教训算对上（上限收窄为 2 且排在前面）
  const usedParent = [];
  const outParent = mod.attach(repo, undefined, x => usedParent.push(x), { text: '检查 remote/ 下的逻辑', platform: 'linux' });
  assert.equal(usedParent.length, 2);
  assert.match(outParent, /子目录远程测试坑/);
  assert.match(outParent, /上层远程目录坑/);
  assert.doesNotMatch(outParent, /无关样式坑/);
  // 反过来：说明里写 REMOTE\TEST\CASE.JS，范围是 remote 的教训也算对上（不分大小写 + 反斜杠归一）
  const usedChild = [];
  const outChild = mod.attach(repo, undefined, x => usedChild.push(x), { text: '修 REMOTE\\TEST\\CASE.JS 的断言', platform: 'linux' });
  assert.equal(usedChild.length, 2);
  assert.match(outChild, /子目录远程测试坑/);
  assert.match(outChild, /上层远程目录坑/);
  // 同前缀但不是目录边界（remote-old/）不算对上，不触发收窄
  const usedOther = [];
  mod.attach(repo, undefined, x => usedOther.push(x), { text: '改 remote-old/index.md 的说明', platform: 'linux' });
  assert.equal(usedOther.length, 3);
  // 返工单实改文件同样双向支持前缀、大小写与反斜杠归一
  const outRework = mod.attach(repo, undefined, undefined, { text: '继续修', files: ['REMOTE\\TEST\\CASE.JS'], platform: 'linux' });
  assert.match(outRework, /子目录远程测试坑/);
  assert.match(outRework, /上层远程目录坑/);
  assert.doesNotMatch(outRework, /无关样式坑/);
  assert.equal(mod.attach(repo, undefined, undefined, { text: '继续修', files: ['remote-old/a.js'], platform: 'linux' }), '');
});

test('同一份审查点名不同文件时分别取证，不凭正文编出未改的文件；中文目录也能比较', t => {
  const { mod } = rig(t);
  const files = ['网页/配色.css', 'tools/run.ps1'];
  mod.add(repo, { files, answer: '- 网页/配色.css 没有焦点样式\n- run.ps1 参数漏了双引号' });
  const [css, script] = mod.list(repo);
  assert.deepEqual(css.scope, { exts: ['.css'], dirs: ['网页'], platform: '' });
  assert.deepEqual(script.scope.exts, ['.ps1']);
  assert.deepEqual(script.scope.dirs, ['tools']);
  const attach = (text, job = {}) => mod.attach(repo, undefined, undefined, { text, ...job });
  assert.match(attach('只改 `网页/按钮.css`').split('- ')[1], /焦点样式/);
  assert.match(attach('只改 网页/按钮.css 的字号').split('- ')[1], /焦点样式/);
  assert.doesNotMatch(attach('继续改', { files: ['其他/按钮.css'] }), /焦点样式|双引号/);
  assert.match(attach('继续改', { files: ['网页/按钮.css'] }), /焦点样式/);
  mod.add(repo, { answer: '没有证据时，猜测的 lib/sample.js 不当作实改' });
  assert.deepEqual(mod.list(repo).at(-1).scope.exts, []);
  mod.add(repo, { files: ['a/form.js', 'b/form.js'], answer: '- b/form.js 没有校验表单' });
  assert.deepEqual(mod.list(repo).at(-1).scope.dirs, ['b']);
});

test('老数据、没线索的单 attach() 输出和旧版逐字节相同', t => {
  const { DIR } = rig(t), file = path.join(DIR, 'lessons.json'), now = Date.now();
  const rows = [
    { id: 'p1', t: now - 1000, title: '规矩', text: '提交前先跑守卫', pinned: true },
    { id: 'r1', t: now - 500, title: '审1', text: '旧审查教训一：接口先判空', n: 2 },
    { id: 'r2', t: now - 400, title: '审2', text: '旧审查教训二：日志别打令牌', recur: 1, n: 2 },
    { id: 'v1', t: now - 300, title: '验1', kind: 'verify', text: '验收「npm test」曾挂在：空值崩溃', cmd: 'npm test' },
    { id: 'ok1', t: now - 200, title: '做法', kind: 'practice', pinned: true, text: '先写复现用例再修逻辑' },
  ];
  fs.writeFileSync(file, JSON.stringify({ [repo]: rows }));
  const mod = L({ DIR });
  const expected = '\n\n## 这个仓库定下的规矩（自动附上，供参考；和这次任务无关的忽略）\n- 提交前先跑守卫\n'
    + '\n\n## 这个仓库之前审查没过的地方（自动附上，供参考；和这次任务无关的忽略）\n- 旧审查教训二：日志别打令牌（犯过 2 次，提醒过还犯，务必注意）\n- 旧审查教训一：接口先判空（犯过 2 次）\n'
    + '\n\n## 这个仓库之前验收没过、后来改好的地方（自动附上，供参考；和这次任务无关的忽略）\n- 验收「npm test」曾挂在：空值崩溃\n'
    + '\n\n## 这个仓库之前被认可的做法（自动附上，供参考；和这次任务无关的忽略）\n- 先写复现用例再修逻辑\n';
  assert.equal(mod.attach(repo), expected);
  assert.equal(mod.attach(repo, undefined, undefined, { text: '随便改点东西', platform: 'linux' }), expected);
});

test('同范围审查和验收各两条，无文件线索保持各五条；常驻和做法不占名额，反馈只记真正附上的编号', t => {
  const { mod } = rig(t);
  mod.pin(repo, { id: 'rule', text: '一条常驻规矩' });
  mod.pin(repo, { id: 'practice', text: '一个认可的做法', form: 'practice' });
  for (const kind of ['review', 'verify']) for (let i = 1; i <= 6; i++)
    mod.add(repo, { kind, items: [distinct(i)], files: ['lib/login.js'] });
  for (const [text, count] of [['修改 lib/login.js', 2], ['修登录页', 5], ['升级到 v1.2.3', 5],
    ['修复导入/导出，调整 CI/CD，A/B 两项已完成 2/3', 5], ['参照 https://example.org/index.html', 5]]) {
    const used = [];
    const prompt = mod.attach(repo, undefined, x => used.push(x), { text, platform: 'linux' });
    for (const kind of ['review', 'verify']) assert.equal(used.filter(x => x.kind === kind).length, count);
    assert.deepEqual(used.filter(x => x.pinned).map(x => x.id), ['rule', 'practice']);
    assert.equal(prompt.split('\n').filter(s => s.startsWith('- ')).length, used.length);
    assert.doesNotMatch(prompt, /把握|适用范围|\b(?:scope|conf)\b/);
  }
});

test('把握只随一次过、提醒后复犯、连续没用上变化，复犯不重复扣，始终在一成到十成之间', t => {
  const { mod } = rig(t);
  const items = [distinct(1)];
  const [{ row }] = mod.put(repo, { items });
  const ids = [row.id], value = () => mod.list(repo)[0].conf;
  const fail = () => mod.outcome(repo, ids, 'review', false, distinct(2));
  assert.equal(value(), 0.5);
  mod.outcome(repo, ids, 'review', true);
  assert.equal(value(), 0.65);
  fail(); fail(); assert.equal(value(), 0.65);
  mod.put(repo, { items, attached: ids });
  mod.outcome(repo, ids, 'review', false, items[0]);
  assert.equal(value(), 0.75);
  fail(); fail(); assert.equal(value(), 0.75);
  fail(); assert.equal(value(), 0.65);
  fail(); assert.equal(value(), 0.55);
  mod.outcome(repo, ids, 'review', true);
  fail(); fail(); assert.equal(value(), 0.7);
  for (let i = 0; i < 12; i++) fail();
  assert.equal(value(), 0.1);
  for (let i = 0; i < 12; i++) mod.put(repo, { items, attached: ids });
  assert.equal(value(), 1);
  assert.equal(mod.stubborn(repo)[0].recur, 13);
});

test('验收先有失败、返工转过才记复犯，第三次附的是同一个坑时不能当作没用上', t => {
  const { mod } = rig(t);
  const key = '验收「npm test」曾挂在：not ok 3 - 日期跨月';
  const [{ row }] = mod.put(repo, { kind: 'verify', items: [key] });
  const ids = [row.id];
  mod.outcome(repo, ids, 'verify', false);
  mod.outcome(repo, ids, 'verify', false);
  mod.outcome(repo, ids, 'verify', false, key);
  mod.put(repo, { kind: 'verify', items: [key], attached: ids });
  assert.equal(mod.list(repo)[0].conf, 0.6);
});

test('把握在相关度相同时影响顺序；久没附按整周衰减，读和预览不改盘，重新附后按原把握记反馈', t => {
  const { DIR, mod } = rig(t), day = 864e5, file = path.join(DIR, 'lessons.json');
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const [{ row: first }] = mod.put(repo, { items: [distinct(1)], files: ['app.js'] });
  mod.add(repo, { items: [distinct(2)], files: ['app.js'] });
  const top = () => mod.attach(repo, undefined, undefined, { text: 'app.js 的接口要先做参数校验' }).split('- ')[1];
  assert.match(top(), /第 2 条/);
  mod.outcome(repo, [first.id], 'review', true);
  assert.match(top(), /第 1 条/);
  assert.match(mod.attach(repo, undefined, undefined, { text: '接口要先做参数校验' }).split('- ')[1], /第 2 条/, '无线索仍按原相关度排');
  const raw = fs.readFileSync(file, 'utf8');
  now += 21 * day - 1;
  assert.equal(mod.list(repo)[0].conf, 0.65);
  now++;
  assert.equal(mod.list(repo)[0].conf, 0.6);
  now += 7 * day;
  assert.equal(mod.list(repo)[0].conf, 0.55);
  top();
  assert.equal(fs.readFileSync(file, 'utf8'), raw);
  mod.outcome(repo, [first.id], 'review', true);
  assert.equal(L({ DIR }).list(repo)[0].conf, 0.8);
});

test('有线索按相关度乘权重、次数、时间挑，无线索同分沿用原清单倒序', t => {
  const { DIR } = rig(t), now = Date.now(), file = path.join(DIR, 'lessons.json');
  const rows = [
    { id: 'a', text: 'alpha beta gamma delta', conf: 0.5, t: now, cmd: 'npm test' },
    { id: 'b', text: 'alpha south north', conf: 1, t: now - 1 },
    { id: 'c', text: 'beta east', conf: 1, t: now - 2 },
  ].map(x => ({ ...x, n: 2, scope: { exts: ['.js'], dirs: [], platform: '' } }));
  fs.writeFileSync(file, JSON.stringify({ [repo]: rows }));
  const order = job => {
    const ids = [];
    L({ DIR }).attach(repo, undefined, x => ids.push(x.id), job);
    return ids;
  };
  // 三条的加权分数分别为 1、1.5 / √3、1.5 / √2。单看把握或直接加把握都会选错。
  assert.deepEqual(order({ text: 'alpha beta index.js' }), ['c', 'a']);
  assert.deepEqual(order({ text: 'index.js' }), ['a', 'b']);
  assert.deepEqual(order({ verify: 'npm test' }), ['c', 'b', 'a']);
  assert.deepEqual(order({ text: '再看一下' }), ['c', 'b', 'a']);
  rows[2].n++;
  fs.writeFileSync(file, JSON.stringify({ [repo]: rows }));
  assert.deepEqual(order({ text: 'index.js' }), ['c', 'a']);
});

test('旧数据没范围时不据文件筛，合并才补；手记不猜范围，可指定范围，落盘先打码', t => {
  const { DIR } = rig(t), file = path.join(DIR, 'lessons.json');
  const old = { id: 'old', t: Date.now(), text: distinct(1), files: ['tools/check.ps1'], cmd: 'powershell check.ps1' };
  fs.writeFileSync(file, JSON.stringify({ [repo]: [old] }));
  const mod = L({ DIR });
  assert.equal(mod.list(repo)[0].conf, 0.5);
  assert.match(mod.attach(repo, undefined, undefined, { text: '改样式 page.css' }), /第 1 条/);
  assert.deepEqual(JSON.parse(fs.readFileSync(file))[repo][0], old);
  mod.add(repo, { items: [old.text] });
  const row = JSON.parse(fs.readFileSync(file))[repo][0];
  assert.deepEqual(row.scope, { exts: ['.ps1'], dirs: ['tools'], platform: 'win32' });
  assert.deepEqual([row.n, row.conf], [2, 0.5]);
  mod.note(repo, { text: 'powershell 执行前先检查路径' });
  assert.equal(mod.list(repo)[1].scope, undefined);
  const secret = 'ghp_' + 'a'.repeat(26);
  mod.note(repo, { text: '记得准备不同字号的截图', scope: { exts: ['.CSS'], dirs: ['web/', secret], platform: 'darwin' } });
  assert.ok(!fs.readFileSync(file, 'utf8').includes(secret));
  assert.deepEqual(mod.list(repo)[2].scope, { exts: ['.css'], dirs: ['web', '[已打码]'], platform: 'darwin' });
  assert.throws(() => mod.note(repo, { text: distinct(3), scope: { platform: 'other' } }), /适用范围/);
});

test('列表每条带正文指纹；带指纹删：对不上 409 不删，对得上才删；不带指纹的老调用照旧', (t) => {
  const { mod } = rig(t);
  const { id } = mod.note(repo, { text: '调用 parse 之前先判空，不然会崩' });
  const row = mod.list(repo).find((x) => x.id === id);
  assert.equal(row.fp, L.fingerprint(row.text));
  assert.match(row.fp, /^[0-9a-f]{12}$/);
  // 看过之后正文被模型改写了
  mod.refine(repo, id, '调用 parse 前判空，传 null 会崩溃', 'model');
  assert.throws(() => mod.forget(id, row.fp), (e) => e.status === 409 && /改过/.test(e.message));
  assert.ok(mod.list(repo).some((x) => x.id === id), '没删');
  const now = mod.list(repo).find((x) => x.id === id);
  assert.equal(mod.forget(id, now.fp), true);
  const b = mod.note(repo, { text: '改配置文件要先备份一份再写' });
  assert.equal(mod.forget(b.id), true, '不带指纹照旧能删');
  assert.equal(mod.forget('nope', 'abc'), false);
});

test('手记满了：会新开一条就 409、一条不挤；和已有相似会并进去的照收', (t) => {
  const { mod, full } = rig(t);
  for (let i = 1; i <= L.KEEP_N; i++) mod.note(repo, { text: distinct(i) });
  assert.equal(mod.list(repo).length, L.KEEP_N);
  const before = JSON.stringify(mod.list(repo).map((x) => x.id));
  assert.throws(() => mod.note(repo, { text: '完全不同的一件事：发版前跑一遍冒烟' }), (e) => e.status === 409 && /满了/.test(e.message));
  assert.equal(JSON.stringify(mod.list(repo).map((x) => x.id)), before, '一条都没挤');
  const merged = mod.note(repo, { text: distinct(5) });
  assert.equal(merged.merged, true); assert.equal(merged.n, 2);
  assert.deepEqual(full, [], '手记不走挤掉回调');
  // 常驻条目不占满额
  mod.pin(repo, { id: 'rule-1', title: '规矩', text: '提交信息用中文动词开头' });
  assert.throws(() => mod.note(repo, { text: '又一件新事：日志里别打令牌' }), /满了/);
});

test('自动提炼的满了照挤最旧的，回调一次带挤掉条数；过期自然清掉的不回调', (t) => {
  const { mod, full } = rig(t);
  for (let i = 1; i <= L.KEEP_N; i++) mod.put(repo, { items: [distinct(i)], title: '审查', src: 'review' });
  assert.deepEqual(full, []);
  mod.put(repo, { items: [distinct(101), distinct(102)], title: '审查', src: 'review' });
  assert.deepEqual(full, [[repo, 2]]);
  const texts = mod.list(repo).map((x) => x.text);
  assert.equal(texts.length, L.KEEP_N);
  assert.ok(!texts.includes(distinct(1)) && !texts.includes(distinct(2)), '挤掉的是最旧的两条');
  assert.ok(texts.includes(distinct(102)));
  // 并进旧条目的不算挤
  mod.put(repo, { items: [distinct(102)], title: '审查', src: 'review' });
  assert.equal(full.length, 1);
});

test('过期清掉不算满额挤掉', (t) => {
  const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-lessons-exp-'));
  t.after(() => fs.rmSync(DIR, { recursive: true, force: true }));
  const old = Date.now() - 31 * 864e5;
  const rows = Array.from({ length: L.KEEP_N }, (_, i) => ({ id: 'o' + i, t: old, title: '审查', text: distinct(i + 1), src: 'review' }));
  fs.writeFileSync(path.join(DIR, 'lessons.json'), JSON.stringify({ [repo]: rows }));
  const full = [], mod = L({ DIR, onFull: (r, n) => full.push([r, n]) });
  mod.put(repo, { items: [distinct(200)], title: '审查', src: 'review' });
  assert.deepEqual(full, []);
  assert.deepEqual(mod.list(repo).map((x) => x.text), [distinct(200)]);
  // 过期的不占满额：手记也收
  assert.equal(mod.note(repo, { text: '手记一条：别在测试里硬等' }).merged, false);
});

test('规则停用带指纹：对不上 409 不停用，对得上停用', async (t) => {
  const rules = require('../flow-rules.js');
  const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-rules-fp-'));
  t.after(() => fs.rmSync(DIR, { recursive: true, force: true }));
  let seq = 0;
  const lessons = L({ DIR }), mod = rules({ DIR, now: () => Date.now(), lessons, getCfg: () => ({}) });
  const note = (reason) => mod.note({ id: 'j' + ++seq, cwd: repo }, reason, '验收未通过', undefined, 'verify');
  const d = mod.draft({ repo, title: '检查边界', text: '补上空值测试', why: '两次漏测', form: 'lesson', keywords: ['null'], events: [note('NULL 漏测').id, note('没有检查 null').id] });
  await mod.approve(d.id);
  const r = mod.list().rules[0];
  assert.match(r.fp, /^[0-9a-f]{12}$/);
  assert.throws(() => mod.retire(d.id, 'ffffffffffff'), (e) => e.status === 409);
  assert.equal(mod.list().rules[0].status, 'active');
  assert.equal(mod.retire(d.id, r.fp).status, 'retired');
});

test('接口：自动挤掉时「需要你处理」里出一张告知卡，同一仓库只一张；MCP forget 带 fp', async (t) => {
  const flow = require('../flow');
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-lessons-api-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = path.join(dir, 'flow');
  fs.mkdirSync(store);
  const now = Date.now();
  const rows = Array.from({ length: L.KEEP_N }, (_, i) => ({ id: 'o' + i, t: now - (L.KEEP_N - i) * 1000, title: '审查', text: distinct(i + 1), src: 'review' }));
  fs.writeFileSync(path.join(store, 'lessons.json'), JSON.stringify({ [repo]: rows }));
  const api = flow({ HOME: dir, CONF_DIR: dir }, { noTimers: true });
  const sign = require('./fixtures/window.js').testWindow(dir);
  const call = (body, source = 'console') => api.handle('/flow/lessons', 'POST', new URLSearchParams(), () => body, source);
  assert.equal((await call({ action: 'add', repo, text: '满了的手记：发版前跑冒烟' }, 'mcp'))[0], 409);
  api._t.lessons().put(repo, { items: [distinct(300)], title: '审查', src: 'review' });
  api._t.lessons().put(repo, { items: [distinct(301)], title: '审查', src: 'review' });
  const sum = (await api.handle('/flow/summary', 'GET', new URLSearchParams(), () => ({}), 'console'))[1];
  const cards = sum.needs.filter((n) => n.kind === 'notice');
  assert.equal(cards.length, 1);
  assert.match(cards[0].title, /踩坑清单满了/);
  assert.match(cards[0].why, /挤掉了 1 条最旧的/);
  const list = (await api.handle('/flow/lessons', 'GET', new URLSearchParams({ repo }), () => ({}), 'mcp'))[1].list;
  assert.equal((await call(sign({ action: 'lesson-forget', id: list[0].id, fp: 'ffffffffffff' })))[0], 409);
  assert.deepEqual(await call(sign({ action: 'lesson-forget', id: list[0].id, fp: list[0].fp })), [200, { ok: true }]);
});
