'use strict';
// 改动审阅的纯函数（第 5 批 C1 / C2）：补丁拆行、并排配对、连续选行、语法高亮
const test = require('node:test');
const assert = require('node:assert');
const jv = require('../../local/public/jobview.js');

const PATCH = [
  'diff --git a/x.js b/x.js',
  'index 1111111..2222222 100644',
  '--- a/x.js',
  '+++ b/x.js',
  '@@ -1,4 +1,4 @@',
  ' a',
  '--- sql comment',
  '+++ new',
  ' c',
  '-old',
  '\\ No newline at end of file',
  '+new',
  '\\ No newline at end of file',
  'diff --git a/y.bin b/y.bin',
  'Binary files a/y.bin and b/y.bin differ',
  'diff --git a/z.md b/z.md',
  'new file mode 100644',
  '--- /dev/null',
  '+++ b/z.md',
  '@@ -0,0 +1 @@',
  '+# 标题',
].join('\n');

test('拆行：块内「--- / +++」按内容算，行号、块号、文件都对', () => {
  const d = jv.jvDiffRows(PATCH);
  const at = (i) => d.rows[i];
  assert.deepStrictEqual([at(6).c, at(6).ln, at(6).side], ['del', 2, 'old'], '删掉的「-- sql comment」不是文件头');
  assert.deepStrictEqual([at(7).c, at(7).ln, at(7).side], ['add', 2, 'new']);
  assert.deepStrictEqual([at(8).c, at(8).ln, at(8).o], ['ctx', 3, 3]);
  assert.strictEqual(at(10).c, 'meta'); assert.strictEqual(at(10).hunk, 0);
  assert.strictEqual(at(12).c, 'meta', '块最后一行后面的 \\ No newline 也算这一块');
  assert.strictEqual(at(13).c, 'h');
  assert.strictEqual(at(5).file, 'x.js');
  assert.deepStrictEqual(d.files.map((f) => [f.file, f.add, f.del, f.head]), [['x.js', 2, 2, 0], ['y.bin', 0, 0, 13], ['z.md', 1, 0, 15]]);
  assert.deepStrictEqual([at(20).c, at(20).ln, at(20).hunk, at(20).file], ['add', 1, 1, 'z.md'], '新文件 @@ -0,0 +1 @@ 省略行数按 1');
  assert.strictEqual(d.cut, false);
  assert.strictEqual(jv.jvDiffRows(PATCH, null, 5).cut, true);
});

test('拆行：每个文件一段指纹，内容变了指纹跟着变', () => {
  const a = jv.jvDiffRows(PATCH).files, b = jv.jvDiffRows(PATCH.replace('+new', '+newer')).files;
  assert.notStrictEqual(a[0].hash, b[0].hash);
  assert.strictEqual(a[2].hash, b[2].hash);
  assert.match(a[0].hash, /^[0-9a-f]{8}$/);
});

test('拆行：带引号的中文路径交给 gitPath 还原', () => {
  const p = 'diff --git "a/\\344\\270\\255.md" "b/\\344\\270\\255.md"\n--- "a/\\344\\270\\255.md"\n+++ "b/\\344\\270\\255.md"\n@@ -1 +1 @@\n-a\n+b';
  const d = jv.jvDiffRows(p, (s) => s.startsWith('"') ? s.slice(1, -1).replace(/\\344\\270\\255/, '中') : s);
  assert.strictEqual(d.files[0].file, '中.md');
  assert.strictEqual(d.rows[4].file, '中.md');
});

test('并排：删增按顺序配对，多出来的一边空着，上下文两边都有', () => {
  const rows = jv.jvDiffRows('diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1,4 +1,3 @@\n k\n-d1\n-d2\n-d3\n+a1\n+a2').rows;
  const s = jv.jvSplit(rows).map((e) => e.full ? 'F' + e.full.i : (e.l ? e.l.i : '-') + '/' + (e.r ? e.r.i : '-'));
  assert.deepStrictEqual(s, ['F0', 'F1', 'F2', 'F3', '4/4', '5/8', '6/9', '7/-']);
});

test('连续选行：同块内给起止和代码，跨块 / 跨文件 / 超 50 行拒', () => {
  const d = jv.jvDiffRows(PATCH);
  const r = jv.jvRange(d.rows, 8, 5);
  assert.deepStrictEqual([r.i, r.i2, r.file, r.line, r.end, r.del], [5, 8, 'x.js', 1, 3, false]);
  assert.strictEqual(r.code, 'a\n（删掉的行）-- sql comment\n++ new\nc');
  assert.ok(jv.jvRange(d.rows, 6, 6).del, '只选删掉的行按旧文件行号');
  assert.match(jv.jvRange(d.rows, 5, 20).error, /同一个文件/);
  const big = 'diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1,0 +1,60 @@\n' + Array.from({ length: 60 }, (_, k) => '+l' + k).join('\n');
  const br = jv.jvDiffRows(big).rows;
  assert.match(jv.jvRange(br, 4, 63).error, /50 行/);
  assert.strictEqual(jv.jvRange(br, 4, 54).end, 51);
});

test('高亮：按扩展名认语言，转义不漏，认不出的只转义', () => {
  assert.strictEqual(jv.jvHl('const a = "x<y" // 注释 42', 'a.js'),
    '<i class="tk">const</i> a = <i class="ts">&quot;x&lt;y&quot;</i> <i class="tc">// 注释 42</i>');
  assert.strictEqual(jv.jvHl('x = 0x1F', 'a.py'), 'x = <i class="tn">0x1F</i>');
  assert.strictEqual(jv.jvHl('<b>&</b>', 'a.txt'), '&lt;b&gt;&amp;&lt;/b&gt;');
  assert.strictEqual(jv.jvHl("fn f<'a>(x: &'a str)", 'a.rs'), '<i class="tk">fn</i> f&lt;&#39;a&gt;(x: &amp;&#39;a str)', 'Rust 的生命周期不当字符串');
  assert.strictEqual(jv.jvHl('# 标题', 'r.md'), '<i class="tk"># 标题</i>');
  const long = 'const ' + 'x'.repeat(500);
  assert.strictEqual(jv.jvHl(long, 'a.js'), long, '太长的行不高亮');
  assert.strictEqual(jv.jvLang('A.PS1'), 'ps');
});

test('主控工具调用聚合卡（第 6 批 C7）：按类计数、反重力结束行和审计行不重复数、拒绝单独计', () => {
  const s = jv.jvToolSum([
    { tool: 'Read', text: '看文件 a.js' }, { tool: 'Read', text: '看文件 b.js' }, { tool: 'Grep', text: '搜索 foo' },
    { tool: 'Bash', text: 'Bash' }, { tool: 'dispatch', text: '派单给 codex：x' }, { tool: 'job_status', text: '查任务 1' }, { tool: 'mystery', text: 'mystery' },
  ]);
  assert.equal(s.text, '看了 2 个文件 · 搜索 1 次 · 执行 1 条命令 · 派单 1 次 · 查进度 1 次 · 其它 1 步');
  assert.equal(s.counted, 7); assert.equal(s.denied, 0);
  const a = jv.jvToolSum([
    { tool: 'read', text: '读文件' }, { tool: 'read', text: '读文件 · 已读' }, { tool: 'read', text: 'read · 放行 · 规则 1 · /p/x' },
    { tool: 'run_command', text: '执行命令' }, { tool: 'run_command', text: 'exec · 拒绝 · 规则 4' }, { tool: 'run_command', text: '执行命令 · 已拒绝' },
  ]);
  assert.equal(a.text, '看了 1 个文件 · 执行 1 条命令');
  assert.equal(a.counted, 2); assert.equal(a.denied, 1);
  assert.deepEqual(jv.jvToolSum([]), { text: '', denied: 0, n: 0, counted: 0, kinds: [] });
});

test('Markdown 预览（第 7 批 C9）：先转义再排版，原始 HTML 和非 http 链接不生效', () => {
  const h = jv.jvMarkdown([
    '# 标题 <script>x</script>', '', '**粗** *斜* `a<b>` [好](https://x.com/?a=1&b=2) [坏](javascript:alert(1)) [相对](docs/a.md)',
    '', '- 一', '  - 嵌套', '- [x] 完成', '', '2. 二', '3. 三', '', '> 引用', '', '| a | b |', '| :-: | --: |', '| 1 | <i> |',
    '', '```js', 'const s = "<x>";', '```', '', '---', '![图](a.png) <img src=x onerror=alert(1)>',
  ].join('\n'));
  assert.match(h, /<h1>标题 &lt;script&gt;x&lt;\/script&gt;<\/h1>/);
  assert.match(h, /<strong>粗<\/strong> <em>斜<\/em> <code>a&lt;b&gt;<\/code>/);
  assert.match(h, /<a href="https:\/\/x\.com\/\?a=1&amp;b=2" target="_blank" rel="noopener noreferrer">好<\/a>/);
  assert.doesNotMatch(h, /href="javascript/); assert.doesNotMatch(h, /href="docs/);
  assert.match(h, /<ul><li>一<ul><li>嵌套<\/li><\/ul><\/li><li class="md-task"><input type="checkbox" disabled checked> 完成<\/li><\/ul>/);
  assert.match(h, /<ol start="2"><li>二<\/li><li>三<\/li><\/ol>/);
  assert.match(h, /<blockquote><p>引用<\/p><\/blockquote>/);
  assert.match(h, /<th style="text-align:center">a<\/th><th style="text-align:right">b<\/th>/);
  assert.match(h, /<td style="text-align:right">&lt;i&gt;<\/td>/);
  assert.match(h, /<pre class="md-code" data-lang="js"><code>const s = &quot;&lt;x&gt;&quot;;<\/code><\/pre>/);
  assert.match(h, /<hr>/);
  assert.doesNotMatch(h, /<img|<script|<i>/); // onerror 只作为转义后的文字出现
  assert.match(jv.jvMarkdown('a | b\n---'), /^<p>a \| b<\/p>\n<hr>$/); // 分隔行没有竖线就不是表格
  assert.equal(jv.jvMarkdown(''), '');
  assert.equal(jv.jvMarkdown('一行  \n二行\n三行'), '<p>一行<br>二行 三行</p>');
});
