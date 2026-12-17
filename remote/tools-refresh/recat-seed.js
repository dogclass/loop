'use strict';
// 一次性：把内置种子目录里改过的分类（cat / cats / 成员 cat）套到线上快照 tools-catalog-live.json。
// 刷新流程沿用上一份快照的分类，光改种子线上不生效；种子里没有的条目（后来发现、提名的）不动。
// 用法：node remote/tools-refresh/recat-seed.js <目录快照所在目录> [--write]（不带 --write 只报数）
const fs = require('node:fs');
const path = require('node:path');
const { readJson, writeText } = require('../jsonfile.js');
const { liveName, validateSnapshot, seed } = require('../tools-directory.js');
const { classify } = require('../tools-taxonomy.js');

function recat(snapshot) {
  const byId = new Map(seed.map(e => [e.id, e]));
  const changed = [];
  const items = snapshot.items.map(e => {
    const s = byId.get(e.id);
    if (!s || s.repo !== e.repo) return e;
    const subCat = new Map((s.members || []).map(m => [m.subdir, m.cat]));
    const members = e.members && e.members.map(m => subCat.has(m.subdir) ? { ...m, cat: subCat.get(m.subdir), ...(m.cats && { cats: [subCat.get(m.subdir)] }) } : m);
    // 顶层分类按合并后的成员现算（线上成员可能比种子多），算法和生成种子的 generate.js 一样
    const c = classify({ ...e, cat: s.cat, ...(members && { members }) });
    const next = { ...e, cat: c.cat, cats: c.cats, ...(members && { members: c.members.map((m, i) => ({ ...members[i], cat: m.cat })) }) };
    if (JSON.stringify(next) !== JSON.stringify(e)) changed.push({ id: e.id, from: (e.cats || []).join(','), to: s.cats.join(',') });
    return next;
  });
  return { snapshot: { ...snapshot, items }, changed };
}

if (require.main === module) {
  const dir = process.argv[2];
  if (!dir) throw Error('用法：node recat-seed.js <目录> [--write]');
  const file = path.join(dir, liveName);
  const { snapshot, changed } = recat(validateSnapshot(readJson(file)));
  for (const c of changed.filter(c => c.from !== c.to)) console.log(c.id, c.from, '->', c.to);
  console.log('改动条目', changed.length, '（其中顶层分类变的', changed.filter(c => c.from !== c.to).length, '）');
  if (process.argv.includes('--write') && changed.length) {
    fs.copyFileSync(file, file + '.bak-recat');
    if (!writeText(file, JSON.stringify(validateSnapshot(snapshot)))) throw Error('快照写入失败');
    console.log('已写入，原文件备份为', liveName + '.bak-recat');
  }
}

module.exports = { recat };
