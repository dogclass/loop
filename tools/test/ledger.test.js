'use strict';
// 台账拆条：11-28 的教训就是审查报告有一整节没进修复清单，所以拆条本身要有测试盯着
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { parse, staleCopies, fixedComment } = require('../ledger.js');

const doc = (f) => path.join(__dirname, '..', '..', 'docs', f);
const { privateDoc } = require('./need-cloud.js'); // 审查报告和台账状态是内部文档，开源导出版没有
const count = (items, re) => items.filter((i) => re.test(i.id)).length;

test('11-27 审查报告：四节一条不漏（安全 14、考虑不足 8、运维 6、核对补的 5）', privateDoc('docs/security-review-20261127.md'), () => {
  const items = parse(doc('security-review-20261127.md'));
  assert.strictEqual(items.length, 33);
  assert.strictEqual(count(items, /-S\d+$/), 14);
  assert.strictEqual(count(items, /-O\d+$/), 8);
  assert.strictEqual(count(items, /-M\d+$/), 6);
  assert.strictEqual(count(items, /-X\d+$/), 5);
  assert.strictEqual(new Set(items.map((i) => i.id)).size, 33, '编号不重');
});
test('11-27：每条都有档位、位置、问题；Codex 的 28 条都挂上了 OpenCode 的核对结论', privateDoc('docs/security-review-20261127.md'), () => {
  const items = parse(doc('security-review-20261127.md'));
  for (const i of items) { assert.ok(/^[高中低]$/.test(i.grade), i.id); assert.ok(i.problem.length > 10, i.id); }
  assert.strictEqual(items.filter((i) => !/-X/.test(i.id) && i.verdict).length, 28);
  const s1 = items.find((i) => i.id === 'R1127-S1');
  assert.match(s1.loc, /local\/server\.js/);
  assert.match(s1.fix, /命名管道/);
  assert.strictEqual(s1.cost, '中');
});
test('11-28 外部审查：P0 3、P1 3、P2 4', privateDoc('docs/external-review-20261128.md'), () => {
  const items = parse(doc('external-review-20261128.md'));
  assert.deepStrictEqual([count(items, /-A\d+$/), count(items, /-B\d+$/), count(items, /-C\d+$/)], [3, 3, 4]);
});
test('12-11 后端审查：三节逐条连续，核对表和部署清单不入账', privateDoc('docs/review-20261211.md'), () => {
  const items = parse(doc('review-20261211.md'));
  const sections = [['S', '安全', 17], ['P', '性能', 10], ['B', '后端其他', 14]];
  assert.deepStrictEqual(items.map(i => [i.id, i.sec]), sections.flatMap(([letter, title, n]) =>
    Array.from({ length: n }, (_, i) => [`R1211-${letter}${i + 1}`, title])));
  assert.deepStrictEqual(['高', '中', '低'].map(g => items.filter(i => i.grade === g).length), [3, 30, 8]);
  for (const i of items) {
    assert.match(i.loc, /\.[\w]+:\d+/, i.id);
    assert.ok(i.problem && i.fix && /^[高中低]$/.test(i.cost), i.id);
  }
});
test('审查基点指向可解析的报告及逐条状态，基点不能冒充修复提交', privateDoc('docs/ledger/review-base.json'), () => {
  const { review } = require(doc('ledger/review-base.json'));
  assert.match(review.commit, /^[a-f0-9]{40}$/);
  assert.match(review.date, /^\d{4}-\d\d-\d\d$/);
  assert.match(review.version, /^\d+\.\d+\.\d+$/);
  if (review.date === '2026-12-11') {
    assert.strictEqual(review.commit, '98bdb41247bbe5e464714af28c25ff4aab969e43');
    assert.strictEqual(review.version, '1.2.13');
  }
  const date = review.date.replace(/-/g, '');
  assert.strictEqual(review.report, 'docs/review-' + date + '.md');
  assert.strictEqual(review.status, 'docs/ledger/status-' + date + '.json');
  const items = parse(doc('../' + review.report));
  assert.ok(items.length > 0);
  assert.deepStrictEqual([...new Set(items.map(i => i.sec))], review.scope);
  const st = require(doc('../' + review.status));
  assert.deepStrictEqual(Object.keys(st).filter(k => !k.startsWith('_')).sort(), items.map(i => i.id).sort());
  for (const { id } of items) {
    const s = st[id];
    assert.ok(['fixed', 'partial', 'open', 'wontfix'].includes(s.st), id);
    assert.ok(typeof s.note === 'string' && s.note.trim(), id);
    if (s.commit) {
      assert.match(s.commit, /^[a-f0-9]{7,40}$/, id);
      assert.ok(!review.commit.startsWith(s.commit), id);
    }
  }
});
test('入账时无修复提交号的副本给出补录提示，有提交号时沿用原格式', () => {
  assert.strictEqual(fixedComment({ deployed: false, note: '已测' }), '已修：提交号待合并后补录（还没部署）。已测');
  assert.strictEqual(fixedComment({ commit: '9bdcfdc' }), '已修：9bdcfdc');
});
test('状态表里写到的编号都真实存在（防止手写错号，条目悄悄落在 open）', privateDoc('docs/ledger/status-20261128.json'), () => {
  const all = new Set([...parse(doc('security-review-20261127.md')), ...parse(doc('external-review-20261128.md'))].map((i) => i.id));
  const st = require(doc('ledger/status-20261128.json'));
  for (const [k, v] of Object.entries(st)) {
    if (k.startsWith('_')) continue;
    assert.ok(all.has(k), '状态表里有不存在的编号 ' + k);
    if (v.st === 'dup') assert.ok(all.has(v.of), `${k} 重复指向的 ${v.of} 不存在`);
    assert.ok(['open', 'fixed', 'partial', 'copy', 'dup'].includes(v.st), k);
    if (v.st === 'fixed') assert.ok(v.commit, k + ' 标了已修要写提交号');
  }
});
test('修在副本：挂超过 12 小时的报出来，最久的在前；没打标时间的不报', () => {
  const H = 3600e3, now = Date.UTC(2026, 10, 28, 12);
  const items = [
    { number: 1, title: 'a', copyAt: now - 30 * H },
    { number: 2, title: 'b', copyAt: now - 11 * H },
    { number: 3, title: 'c', copyAt: now - 13 * H },
    { number: 4, title: 'd', copyAt: 0 },
  ];
  assert.deepStrictEqual(staleCopies(items, now).map((i) => i.number), [1, 3]);
  assert.deepStrictEqual(staleCopies(items, now, 48).map((i) => i.number), []);
});
