#!/usr/bin/env node
'use strict';
// 问题台账：所有审查结论、预审意见、复查发现都进 GitHub Issues，一条一个，每条都要处置（修 / 不修写理由）。
// 不靠调度者记忆决定修什么（11-28 教训：11-27 审查的「考虑不足」一整节没进修复清单）。
//
//   node tools/ledger.js parse <报告.md>                 只拆条、打印（不联网），核对拆得对不对
//   node tools/ledger.js import <报告.md> [状态.json]    拆条入账：建 issue；状态 fixed 的直接关掉并写修复提交；dup 的写成原条目下的评论
//   node tools/ledger.js status                          未处置的条数（按档位）；deploy --check 会顺带打印
//   node tools/ledger.js pull                            把未处置的导出到 docs/ledger/open.md（VPS 上没有 gh，审查员 / 执行者读这份）
//   node tools/ledger.js done <ID> <提交号> [说明]       修好一条：关掉并记提交号
//
// 条目编号：报告前缀 + 节字母 + 序号，例如 R1127-S1（11-27 报告·安全第 1 条）。标题以 [编号] 开头，重复导入不会重复建。
// 需要 gh（GitHub CLI）已登录；零依赖。

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');

// ---------------------------------------------------------------- 报告格式
// 每份报告：编号前缀 + 各节标题 → 字母。条目两种写法：
//   N. **【高】标题** —— 位置 —— 问题 —— 改法（修复成本：中）
//   N. **标题** — 说明            （核对时补的条目，没写档位的按「低」）
const REPORTS = {
  'security-review-20261127.md': {
    prefix: 'R1127', src: '11-27 审查（Codex 出报告，OpenCode 交叉核对）',
    sections: [[/^## 一、安全问题和漏洞/, 'S', '安全'], [/^## 二、考虑不足/, 'O', '考虑不足'], [/^## 三、日常运维和补丁/, 'M', '运维'], [/^## 四、漏掉的问题/, 'X', '核对时补的'],
      [/^## 一、逐条判定/, 'vS'], [/^## 二、逐条判定/, 'vO'], [/^## 三、逐条判定/, 'vM'], [/^## (最值得|已经做得好|二、OpenCode|五、建议)/, '']],
  },
  'external-review-20261128.md': {
    prefix: 'R1128', src: '11-28 外部审查（用户转来的截图）',
    sections: [[/^## 一、P0/, 'A', 'P0'], [/^## 二、P1/, 'B', 'P1'], [/^## 三、P2/, 'C', 'P2']],
  },
  'review-20261211.md': {
    prefix: 'R1211', src: '12-11 后端审查（1.2.13）',
    sections: [[/^## 一、安全/, 'S', '安全'], [/^## 二、性能/, 'P', '性能'], [/^## 三、后端其他/, 'B', '后端其他']],
  },
};

function parse(file) {
  const name = path.basename(file);
  const spec = REPORTS[name];
  if (!spec) throw new Error(`不认识这份报告：${name}。在 tools/ledger.js 的 REPORTS 里登记它的编号前缀和各节标题`);
  const items = []; const verdict = {};
  let sec = '', label = '';
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const hit = spec.sections.find(([re]) => re.test(line));
    if (hit) { sec = hit[1]; label = hit[2] || ''; continue; }
    if (/^## /.test(line)) { sec = ''; continue; }
    if (!sec) continue;
    if (sec.startsWith('v')) { // 交叉核对的判定，挂到原条目上
      const m = line.match(/^\*\*(\d+)\. .+? — (.+?)\*\*$/) || line.match(/^(\d+)\. .+? — \*\*(.+?)\*\*/);
      if (m) verdict[`${spec.prefix}-${sec.slice(1)}${m[1]}`] = m[2];
      continue;
    }
    let m = line.match(/^(\d+)\. \*\*【(高|中|低)】(.+?)\*\*\s*——\s*(.+)$/);
    if (m) {
      const [loc, problem, ...fix] = m[4].split(/\s*——\s*/);
      const fx = fix.join(' —— ');
      items.push({ id: `${spec.prefix}-${sec}${m[1]}`, grade: m[2], title: m[3].trim(), loc: loc.trim(), problem: (problem || '').trim(), fix: fx.replace(/（修复成本：.）\s*$/, '').trim(), cost: (fx.match(/修复成本：(.)/) || [])[1] || '', sec: label, src: spec.src });
      continue;
    }
    m = line.match(/^(\d+)\. \*\*(.+?)\*\*\s*—\s*(.+)$/);
    if (m) items.push({ id: `${spec.prefix}-${sec}${m[1]}`, grade: '低', title: m[2].trim(), loc: (m[3].match(/`[^`]+`/) || [''])[0], problem: m[3].trim(), fix: '', cost: (m[3].match(/成本(.)/) || [])[1] || '', sec: label, src: spec.src });
  }
  for (const it of items) if (verdict[it.id]) it.verdict = verdict[it.id];
  return items;
}

// ---------------------------------------------------------------- gh
function gh(args, input) {
  const r = spawnSync('gh', args, { cwd: ROOT, encoding: 'utf8', input, windowsHide: true });
  if (r.error) throw new Error('没找到 gh（GitHub CLI）。装好后先跑 gh auth login');
  if (r.status !== 0) throw new Error(`gh ${args.slice(0, 2).join(' ')} 失败：${(r.stderr || r.stdout).trim().split('\n').pop()}`);
  return r.stdout;
}
const ghJson = (args) => JSON.parse(gh(args) || '[]');
const LABELS = [
  ['档位:高', 'b60205', '会出安全或数据事故'], ['档位:中', 'd93f0b', '会出故障或静默失效'], ['档位:低', 'fbca04', '小隐患 / 改进'],
  ['修在副本', '5319e7', '修复在 VPS 工作副本 ~/work/vps-console，统一审查后合并'], ['部分修复', '1d76db', '修了一部分，正文写着还差什么'],
  ['未部署', 'c5def5', '仓库里修好了，还没部署到 VPS'], ['审查结论', 'ededed', '来自审查报告'], ['不修', 'ffffff', '决定不修：正文写理由（高档要用户点头）'],
];
function ensureLabels() { for (const [n, c, d] of LABELS) gh(['label', 'create', n, '--color', c, '--description', d, '--force']); }
function existing() {
  const map = {};
  for (const i of ghJson(['issue', 'list', '--state', 'all', '--limit', '1000', '--json', 'number,title,state'])) {
    const m = i.title.match(/^\[([A-Z0-9-]+)\]/); if (m) map[m[1]] = i;
  }
  return map;
}

function body(it, st) {
  const L = [
    `**档位** ${it.grade}　**来源** ${it.src} · ${it.sec}第 ${it.id.replace(/^.*?([0-9]+)$/, '$1')} 条${it.cost ? `　**修复成本** ${it.cost}` : ''}`,
    it.verdict ? `**交叉核对** ${it.verdict}` : '',
    it.loc ? `**位置** ${it.loc}` : '',
    '', '### 问题', it.problem,
    it.fix ? '\n### 建议改法\n' + it.fix : '',
    '\n### 怎么算修好', '- [ ] 改掉（写明提交号）\n- [ ] 有测试或守卫规则防复发（tools/guard.js / remote/test）\n- [ ] 部署后实测过',
    st && st.note ? `\n### 现状（${new Date().toISOString().slice(0, 10)} 核对）\n${st.note}` : '',
  ];
  return L.filter((x) => x !== '').join('\n');
}

function fixedComment(st) {
  const ref = st.commit || '提交号待合并后补录';
  return `已修：${ref}${st.deployed === false ? '（还没部署）' : ''}${st.note ? '。' + st.note : ''}`;
}

function importReport(file, statusFile) {
  const items = parse(file);
  const status = statusFile ? JSON.parse(fs.readFileSync(statusFile, 'utf8')) : {};
  ensureLabels();
  const have = existing();
  let made = 0, closed = 0, dups = 0;
  for (const it of items) {
    const st = status[it.id] || { st: 'open' };
    if (st.st === 'dup') { // 不另建：写到原条目下面
      const orig = have[st.of];
      if (!orig) { console.log(`跳过 ${it.id}：原条目 ${st.of} 还没入账（先导入那份报告）`); continue; }
      if (have[it.id]) continue;
      gh(['issue', 'comment', String(orig.number), '--body', `**${it.src}又指出了一次**（${it.id}，档位 ${it.grade}）：${it.title}\n\n${it.problem}${it.fix ? '\n\n建议：' + it.fix : ''}${st.note ? '\n\n' + st.note : ''}`]);
      have[it.id] = { number: orig.number }; dups++; continue;
    }
    if (have[it.id]) continue;
    const labels = [`档位:${it.grade}`, '审查结论'];
    if (st.st === 'copy') labels.push('修在副本');
    if (st.st === 'partial') labels.push('部分修复');
    if (st.deployed === false) labels.push('未部署');
    const url = gh(['issue', 'create', '--title', `[${it.id}] ${it.title}`.slice(0, 120), '--body-file', '-', '--label', labels.join(',')], body(it, st)).trim();
    const num = url.split('/').pop(); have[it.id] = { number: num }; made++;
    if (st.st === 'fixed') { gh(['issue', 'close', num, '--comment', fixedComment(st)]); closed++; }
    console.log(`${it.id} → #${num}${st.st !== 'open' ? `（${st.st}）` : ''}`);
  }
  console.log(`\n入账完：新建 ${made} 条（其中 ${closed} 条已修直接关掉），重复的 ${dups} 条写进了原条目`);
}

function openItems() {
  return ghJson(['issue', 'list', '--state', 'open', '--limit', '1000', '--json', 'number,title,labels,updatedAt'])
    .map((i) => ({ ...i, labels: i.labels.map((l) => l.name), grade: ((i.labels.find((l) => /^档位:/.test(l.name)) || {}).name || '档位:?').slice(3) }));
}
// 「修在副本」规矩是当天审、当天合。光有标签等于靠自觉（11-28 复查 R1128-D1：7 条挂了一天多没人合），所以按打标时间算，超时直接报。
const COPY_MAX_H = 12;
// 纯函数：items = [{ number, title, copyAt(毫秒) }]，返回挂超过 maxH 小时的（最久的在前）
function staleCopies(items, now, maxH = COPY_MAX_H) {
  return items.filter((i) => i.copyAt && now - i.copyAt > maxH * 3600e3).sort((a, b) => a.copyAt - b.copyAt);
}
// 每条开着的「修在副本」最近一次被打上这个标签的时间（GraphQL 一次取完）
function copyLabelTimes() {
  const repo = gh(['repo', 'view', '--json', 'nameWithOwner', '-q', '.nameWithOwner']).trim();
  const [owner, name] = repo.split('/');
  const q = 'query($o:String!,$n:String!){repository(owner:$o,name:$n){issues(first:100,states:OPEN,labels:["修在副本"]){nodes{number title timelineItems(itemTypes:[LABELED_EVENT],last:20){nodes{... on LabeledEvent{createdAt label{name}}}}}}}}';
  const r = JSON.parse(gh(['api', 'graphql', '-f', 'query=' + q, '-F', 'o=' + owner, '-F', 'n=' + name]));
  return r.data.repository.issues.nodes.map((i) => {
    const ev = i.timelineItems.nodes.filter((e) => e.label && e.label.name === '修在副本').pop();
    return { number: i.number, title: i.title, copyAt: ev ? Date.parse(ev.createdAt) : 0 };
  });
}
function status(quiet) {
  const list = openItems();
  const n = (g) => list.filter((i) => i.grade === g).length;
  let line = `台账：未处置 ${list.length} 条（高 ${n('高')}、中 ${n('中')}、低 ${n('低')}；其中修在副本待合并 ${list.filter((i) => i.labels.includes('修在副本')).length}、部分修复 ${list.filter((i) => i.labels.includes('部分修复')).length}）`;
  if (list.some((i) => i.labels.includes('修在副本'))) {
    try {
      const old = staleCopies(copyLabelTimes(), Date.now());
      if (old.length) line += `\n!! 修在副本超过 ${COPY_MAX_H} 小时还没合（规矩：当天审、当天合）：` + old.map((i) => `#${i.number}（${Math.round((Date.now() - i.copyAt) / 3600e3)} 小时）`).join('、');
    } catch (e) { line += '\n（没查到「修在副本」的挂起时间：' + e.message.split('\n')[0] + '）'; }
  }
  if (!quiet) console.log(line);
  return line;
}
function pull() {
  const order = { 高: 0, 中: 1, 低: 2 };
  const list = openItems().sort((a, b) => (order[a.grade] ?? 3) - (order[b.grade] ?? 3) || a.number - b.number);
  const md = ['# 台账：未处置的问题', '', `（${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC 从 GitHub Issues 导出：node tools/ledger.js pull。审查时先读这份：这里的已知问题不用再报，只核对修没修、有没有新问题。）`, '',
    ...list.map((i) => `- #${i.number} 【${i.grade}】${i.title}${i.labels.filter((l) => !/^档位:|审查结论/.test(l)).map((l) => `〔${l}〕`).join('')}`), ''].join('\n');
  fs.mkdirSync(path.join(ROOT, 'docs/ledger'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'docs/ledger/open.md'), md); // guard:ok 导出给人读的清单，不是状态文件
  console.log(`已导出 ${list.length} 条到 docs/ledger/open.md`);
}
function done(id, commit, note) {
  const it = existing()[id]; if (!it) throw new Error('台账里没有 ' + id);
  gh(['issue', 'close', String(it.number), '--comment', `已修：${commit}${note ? '。' + note : ''}`]);
  console.log(`${id}（#${it.number}）已关`);
}

if (require.main === module) {
  const [cmd, a, b, c] = process.argv.slice(2);
  try {
    if (cmd === 'parse') { const its = parse(a); for (const i of its) console.log(`${i.id}\t${i.grade}\t${i.title}${i.verdict ? '\t〔' + i.verdict + '〕' : ''}`); console.log(`共 ${its.length} 条`); }
    else if (cmd === 'import') importReport(a, b);
    else if (cmd === 'status') status();
    else if (cmd === 'pull') pull();
    else if (cmd === 'done') done(a, b, c);
    else { console.log(fs.readFileSync(__filename, 'utf8').split('\n').slice(1, 14).join('\n')); process.exitCode = 2; }
  } catch (e) { console.error(e.message); process.exitCode = 1; }
}
module.exports = { parse, status, staleCopies, copyLabelTimes, REPORTS, fixedComment };
