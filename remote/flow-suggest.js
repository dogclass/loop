'use strict';
// 队形建议（只建议期）：派单时按一张固定规则表说「这单该走哪种队形」，只记下来和实际怎么派的对比，不改派法、不调模型。
// 攒够样本后，哪一类单建议和结果都靠谱，再考虑放开自动切换（见 docs：VPS 工作流自动搭队形）。
const TEAMS = { accept: '验收先行', opencode: '直接派 OpenCode', codex: '直接派 Codex（重档）' };
// 一两行的小改：短需求 + 明显的小改字眼
const SMALL = /错别字|typo|文案|措辞|改名|重命名|注释|一两行|一行|两行|小改|(改|换|修)(一|两|个)(处|个字|个词|个数|个值)/i;
// 需求很大：重构、跨模块、迁移……
const BIG = /重构|架构|迁移|跨(多个)?模块|整个(项目|仓库|系统)|全面(改|重写|升级)|大改|重写|refactor|migrat/i;

function suggest({ mode, prompt }) {
  const p = String(prompt || ''), len = p.length;
  if (mode !== 'write') return { team: 'opencode', why: '只读分析' };
  if (len <= 200 && SMALL.test(p)) return { team: 'opencode', why: '一两行小改' };
  if (len > 3000) return { team: 'codex', why: '需求很长' };
  if (BIG.test(p)) return { team: 'codex', why: '重构 / 跨模块' };
  return { team: 'accept', why: '一般写单' };
}
// 实际走的队形：内置「验收先行」→ accept；别的流程 → pipe；直接派 → 执行者名
const actualOf = ({ pipeId, executor }) => (pipeId ? (pipeId === 'b-accept' ? 'accept' : 'pipe') : String(executor || '?'));
const teamName = (k, names = {}) => TEAMS[k] || (k === 'pipe' ? '别的流程' : '直接派 ' + (names[k] || k));
// 实际派法只说派给谁（直接派 Codex 不一定是重档）
const actualName = (k, names = {}) => (k === 'accept' ? TEAMS.accept : k === 'pipe' ? '别的流程' : '直接派 ' + (names[k] || k));

// 周小结：建议和实际一致几张，不一致的按「建议 → 实际」分组
const sugInit = () => ({ n: 0, same: 0, diff: {} });
function sugAdd(s, r) {
  s.n++;
  if (r.team === r.actual) { s.same++; return; }
  const k = r.team + '>' + r.actual; s.diff[k] = (s.diff[k] || 0) + 1;
}
function sugText(s, names) {
  if (!s || !s.n) return '';
  const d = Object.entries(s.diff).sort((a, b) => b[1] - a[1]).slice(0, 4)
    .map(([k, n]) => { const [a, b] = k.split('>'); return `建议${teamName(a, names)}、实际${actualName(b, names)} ${n} 张`; });
  return `队形建议 ${s.n} 张（和实际一致 ${s.same}` + (d.length ? `；${d.join('、')}` : '') + '）';
}

module.exports = { suggest, actualOf, teamName, sugInit, sugAdd, sugText, TEAMS };
